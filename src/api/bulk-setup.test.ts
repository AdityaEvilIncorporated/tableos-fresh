import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { base32Decode, totp } from '../core/totp.ts';
import { getOwnerPool } from '../db/pg.ts';
import { ADMIN_TOTP_BASE32 } from '../db/seed-data.ts';
import { seed } from '../db/seed.ts';
import { parseStaffLines, qrSheet, weakPin } from '../services/bulk-setup.ts';
import { createClient, startTestServer, type TestClient, type TestServer } from '../testing/harness.ts';
import { resetAdminLimits } from './routes/admin.ts';
import { resetSignInLimits } from './routes/auth.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const rnd = (n: number, a = 'ABCDEFGHJKLMNPQRSTUVWXYZ') => Array.from({ length: n }, () => a[Math.floor(Math.random() * a.length)]).join('');

describe('bulk setup helpers', () => {
  it('refuses easy PINs', () => {
    for (const p of ['0000', '7777', '1234', '6789', '9876', '1212', '1122', '1987', '2024']) expect(weakPin(p), p).toBe(true);
    for (const p of ['4071', '8352', '1358', '9024']) expect(weakPin(p), p).toBe(false);
  });
  it('reads "Name - role" lines with common role words and lists bad lines', () => {
    expect(parseStaffLines('Ravi - cashier\nSita, captain\n\nMohan: cook\nAnil Kumar\twaiter')).toEqual({
      ok: true,
      rows: [{ name: 'Ravi', role: 'cashier' }, { name: 'Sita', role: 'waiter' }, { name: 'Mohan', role: 'kitchen' }, { name: 'Anil Kumar', role: 'waiter' }],
    });
    expect(parseStaffLines('Ravi\nSita - owner')).toEqual({
      ok: false,
      errors: ['Line 1: write it like "Ravi - cashier". Roles: manager, cashier, waiter or kitchen.', 'Line 2: write it like "Ravi - cashier". Roles: manager, cashier, waiter or kitchen.'],
    });
  });
  it('makes a QR sheet PDF with 12 codes a page', async () => {
    const tables = Array.from({ length: 13 }, (_, i) => ({ label: `T${i + 1}`, code: `ABC-T${i + 1}` }));
    const pdf = (await qrSheet(tables, 'Café Sunrise', 'https://pos.example.in')).toString('latin1');
    expect(pdf.startsWith('%PDF-1.4')).toBe(true);
    expect(pdf).toContain('/Count 2');
    expect(pdf).toContain('(Table T13) Tj');
    expect(pdf).toContain('(Cafe Sunrise) Tj');
    expect(pdf.trimEnd().endsWith('%%EOF')).toBe(true);
  });
});

describe.skipIf(!hasDb)('bulk setup', () => {
  let s: TestServer;
  beforeAll(async () => {
    await seed();
    s = await startTestServer();
  }, 30_000);
  afterAll(() => s.close());

  async function adminAs(email: string, password: string): Promise<TestClient> {
    resetSignInLimits();
    resetAdminLimits();
    const api = createClient(s.url);
    expect((await api.post('/api/auth/sign-in/email', { email, password })).status).toBe(200);
    expect((await api.post('/api/auth/two-factor/verify-totp', { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) })).status).toBe(200);
    return api;
  }

  /** A new restaurant (plan given) with its owner on a till. */
  async function restaurant(planId = 'growth') {
    const a = await adminAs('admin@tableos.test', 'demo-admin-pass');
    const c = rnd(4);
    const email = `bulk-${c.toLowerCase()}@example.test`;
    const r = await a.post('/api/admin/restaurants', { name: `Bulk ${c} Cafe`, ownerEmail: email, city: 'Pune', planId, outletCode: c });
    expect(r.status, r.text).toBe(201);
    const owner = createClient(s.url);
    const token = r.body.inviteLink.split('/').pop();
    expect((await owner.post(`/api/invites/${token}/accept`, { password: 'bulk-owner-pass-1', confirmPassword: 'bulk-owner-pass-1', pin: '8642' })).status).toBe(201);
    expect((await owner.post('/api/auth/sign-in/email', { email, password: 'bulk-owner-pass-1' })).status).toBe(200);
    expect((await owner.post('/api/pos/terminals', { name: 'Till 1' })).status).toBe(201);
    expect((await owner.post('/api/pos/switch-user', { pin: '8642' })).status).toBe(200);
    return { a, owner, id: r.body.restaurant.id as string, code: c };
  }

  it('adds tables from ranges all at once, refuses clashes without adding any, and prints one QR sheet', async () => {
    const { owner } = await restaurant();
    const r = await owner.post('/api/tables/bulk', { ranges: 'T1-T12, F1, P1-P2', seats: 6 });
    expect(r.status, r.text).toBe(201);
    expect(r.body.message).toBe('15 tables added.');
    expect(r.body.tables.every((t: { seats: number }) => t.seats === 6)).toBe(true);
    const again = await owner.post('/api/tables/bulk', { ranges: 'T12-T14' });
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe('T12 already exists. Nothing was added.');
    expect((await owner.get('/api/tables')).body.tables).toHaveLength(15);
    const bad = await owner.post('/api/tables/bulk', { ranges: 'T5-T1' });
    expect(bad.status).toBe(422);
    expect(bad.body.error.fields.ranges).toBe('T5-T1: the second number must be bigger, like T1-T20.');
    const pdf = await fetch(`${s.url}/api/tables/qr-sheet.pdf`, { headers: { cookie: [...owner.cookies].map(([k, v]) => `${k}=${v}`).join('; ') } });
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('content-type')).toBe('application/pdf');
    expect(Buffer.from(await pdf.arrayBuffer()).toString('latin1')).toContain('/Count 2');
    const log = await owner.get('/api/activity');
    expect(JSON.stringify(log.body)).toContain('15 tables added.');
  });

  it('adds staff from lines with unique, non-obvious PINs shown once, within the plan', async () => {
    const { owner } = await restaurant('starter');
    const r = await owner.post('/api/staff/bulk', { lines: 'Ravi - cashier\nSita - waiter\nMohan - cook' });
    expect(r.status, r.text).toBe(201);
    const pins = r.body.staff.map((x: { pin: string }) => x.pin);
    expect(new Set([...pins, '8642']).size).toBe(4);
    for (const p of pins) expect(weakPin(p)).toBe(false);
    expect(Buffer.from(r.body.slipPdf, 'base64').toString('latin1')).toContain('(Ravi) Tj');
    // Each PIN works for its person.
    expect((await owner.post('/api/pos/switch-user', { pin: pins[1] })).body.staff.name).toBe('Sita');
    // PINs are not in the staff list or the activity log.
    expect((await owner.post('/api/pos/switch-user', { pin: '8642' })).status).toBe(200);
    const list = JSON.stringify((await owner.get('/api/staff')).body);
    const log = JSON.stringify((await owner.get('/api/activity')).body);
    for (const p of pins) {
      expect(list).not.toContain(`"${p}"`);
      expect(log).not.toContain(p);
    }
    // Starter allows 10 staff: owner + 3 now, so 7 more fit and 8 do not.
    const eight = Array.from({ length: 8 }, (_, i) => `Helper ${i} - waiter`).join('\n');
    const over = await owner.post('/api/staff/bulk', { lines: eight });
    expect(over.status).toBe(403);
    expect(over.body.error.code).toBe('plan_limit');
    const bad = await owner.post('/api/staff/bulk', { lines: 'Ravi' });
    expect(bad.status).toBe(422);
  });

  it('admin copies menu, tables, stations and printer from another restaurant; audited; never staff', async () => {
    const src = await restaurant();
    await src.owner.post('/api/tables/bulk', { ranges: 'A1-A3', seats: 2 });
    const cat = await src.owner.post('/api/categories', { name: 'Tiffin' });
    await src.owner.post('/api/menu/items', { name: 'Idli', categoryId: cat.body.category.id, gstRate: 5, variants: [{ name: '2 pcs', pricePaise: 4000 }, { name: '4 pcs', pricePaise: 7000 }] });
    await src.owner.put('/api/kds/stations', { stations: [{ code: 'kitchen', name: 'Kitchen', lateMinutes: 15 }, { code: 'tawa', name: 'Tawa', lateMinutes: 10 }] });
    await src.owner.post('/api/staff/bulk', { lines: 'Copy Me - waiter' });

    const dst = await restaurant();
    const support = await adminAs('support@tableos.test', 'demo-support-pass');
    const r = await support.post(`/api/admin/restaurants/${dst.id}/copy-setup`, { fromOutletCode: src.code, parts: ['menu', 'tables', 'stations', 'printer'] });
    expect(r.status).toBe(403);
    const same = await dst.a.post(`/api/admin/restaurants/${dst.id}/copy-setup`, { fromOutletCode: dst.code, parts: ['menu'] });
    expect(same.status).toBe(422);
    const ok = await dst.a.post(`/api/admin/restaurants/${dst.id}/copy-setup`, { fromOutletCode: src.code.toLowerCase(), parts: ['menu', 'tables', 'stations', 'printer'] });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.body.message).toBe(`Copied from Bulk ${src.code} Cafe (${src.code}): menu (1 items), 3 tables, 2 kitchen stations, printer settings.`);
    const menu = JSON.stringify((await dst.owner.get('/api/menu')).body);
    expect(menu).toContain('Idli');
    expect(menu).toContain('4 pcs');
    const tables = (await dst.owner.get('/api/tables')).body.tables;
    expect(tables.map((t: { code: string }) => t.code).sort()).toEqual([`${dst.code}-A1`, `${dst.code}-A2`, `${dst.code}-A3`]);
    expect(JSON.stringify((await dst.owner.get('/api/staff')).body)).not.toContain('Copy Me');
    const audit = await dst.a.get(`/api/admin/audit?action=restaurant.setup_copied&restaurant=${dst.id}`);
    expect(audit.body.entries[0]).toMatchObject({ adminEmail: 'admin@tableos.test', summary: ok.body.message });
    const n = await getOwnerPool().query(`SELECT count(*)::int n FROM kitchen_stations s JOIN outlets o ON o.id = s.outlet_id WHERE o.code = $1 AND s.deleted_at IS NULL`, [dst.code]);
    expect(n.rows[0].n).toBe(2);
  });
});
