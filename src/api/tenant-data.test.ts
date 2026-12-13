import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { base32Decode, totp } from '../core/totp.ts';
import { getOwnerPool } from '../db/pg.ts';
import { ADMIN_TOTP_BASE32 } from '../db/seed-data.ts';
import { seed } from '../db/seed.ts';
import { readExport } from '../ops/tenant-export.ts';
import { unzip } from '../ops/zip.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';
import { resetAdminLimits } from './routes/admin.ts';
import { resetSignInLimits } from './routes/auth.ts';
import { resetExportLimits } from './routes/database.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const rnd = (n: number, a = 'ABCDEFGHJKLMNPQRSTUVWXYZ') => Array.from({ length: n }, () => a[Math.floor(Math.random() * a.length)]).join('');
const gstin = () => `27${rnd(5)}${rnd(4, '0123456789')}${rnd(1)}1Z${rnd(1, '0123456789')}`;

describe.skipIf(!hasDb)('restaurant data tools', () => {
  let s: TestServer;
  beforeAll(async () => {
    await seed();
    s = await startTestServer();
  }, 30_000);
  afterAll(() => s.close());

  async function admin() {
    resetSignInLimits();
    resetAdminLimits();
    resetExportLimits();
    const api = createClient(s.url);
    expect((await api.post('/api/auth/sign-in/email', { email: 'admin@tableos.test', password: 'demo-admin-pass' })).status).toBe(200);
    expect((await api.post('/api/auth/two-factor/verify-totp', { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) })).status).toBe(200);
    return api;
  }

  /** A restaurant with an owner who accepted the invite, a till, a table and a menu item. */
  async function restaurant() {
    const a = await admin();
    const code = rnd(4);
    const email = `data-${code.toLowerCase()}@example.test`;
    const r = await a.post('/api/admin/restaurants', {
      name: `Data ${code} Cafe`, address: '1 Test Road, Pune 411001', gstin: gstin(), fssai: rnd(14, '0123456789'), ownerEmail: email, outletCode: code,
    });
    expect(r.status, r.text).toBe(201);
    const token = r.body.inviteLink.split('/invite/')[1];
    const anon = createClient(s.url);
    expect((await anon.post(`/api/invites/${token}/accept`, { password: 'owner-pass-123', confirmPassword: 'owner-pass-123', pin: '4321' })).status).toBeLessThan(300);
    const owner = createClient(s.url);
    resetSignInLimits();
    expect((await owner.post('/api/auth/sign-in/email', { email, password: 'owner-pass-123' })).status).toBe(200);
    expect((await owner.post('/api/pos/terminals', { name: 'Till' })).status).toBe(201);
    expect((await owner.post('/api/pos/switch-user', { pin: '4321' })).status).toBeLessThan(300);
    expect((await owner.post('/api/tables', { label: 'T1', seats: 4 })).status).toBe(201);
    const cat = await owner.post('/api/categories', { name: 'Drinks' });
    expect((await owner.post('/api/menu/items', { categoryId: cat.body.category.id, name: 'Lassi', pricePaise: 8000, gstRate: 5 })).status).toBe(201);
    return { a, owner, id: r.body.restaurant.id as string, name: `Data ${code} Cafe`, code, email };
  }

  it('export: zip with CSV and JSON per table, GST summary and checksums, no PINs; downloads are audited', async () => {
    const x = await restaurant();
    const made = await x.a.post(`/api/admin/restaurants/${x.id}/exports`);
    expect(made.status, made.text).toBe(201);
    const res = await fetch(`${s.url}/api/admin/restaurants/${x.id}/exports/${made.body.export.id}/download`, {
      headers: { cookie: [...x.a.cookies].map(([k, v]) => `${k}=${v}`).join('; ') },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');
    const buf = Buffer.from(await res.arrayBuffer());
    const files = unzip(buf);
    for (const f of ['manifest.json', 'README.txt', 'gst-summary.csv', 'restaurant.json', 'menu_items.csv', 'menu_items.json', 'tables.json', 'staff.json']) {
      expect(files.has(f), f).toBe(true);
    }
    expect(files.get('menu_items.csv')!.toString()).toContain('Lassi');
    const staff = JSON.parse(files.get('staff.json')!.toString());
    expect(staff[0]).not.toHaveProperty('pin_hash');
    expect(staff[0]).not.toHaveProperty('pin_lookup');
    expect(files.has('terminals.json')).toBe(false);
    const m = readExport(buf).manifest;
    expect(m.restaurant.id).toBe(x.id);
    expect(m.rows.menu_items).toBe(1);
    const audit = await x.a.get(`/api/admin/audit?restaurant=${x.id}`);
    expect(audit.body.entries.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(['restaurant.data_exported', 'restaurant.export_downloaded']));
    // A changed file is caught by its checksum.
    const bad = new Map(files);
    bad.set('menu_items.json', Buffer.from('[]'));
    const { zip } = await import('../ops/zip.ts');
    expect(() => readExport(zip([...bad].map(([name, data]) => ({ name, data }))))).toThrow();
  });

  it('owners make and download their own export; other staff cannot', async () => {
    const x = await restaurant();
    const made = await x.owner.post('/api/data/exports');
    expect(made.status, made.text).toBe(201);
    const list = await x.owner.get('/api/data/exports');
    expect(list.body.exports[0]).toMatchObject({ id: made.body.export.id, kind: 'owner' });
    const dl = await fetch(`${s.url}/api/data/exports/${made.body.export.id}/download`, { headers: { cookie: [...x.owner.cookies].map(([k, v]) => `${k}=${v}`).join('; ') } });
    expect(dl.status).toBe(200);
    const anon = createClient(s.url);
    expect((await anon.post('/api/data/exports')).status).toBe(401);
    const activity = await x.owner.get('/api/activity');
    expect(JSON.stringify(activity.body)).toContain('Data export made');
  });

  it('clone makes a new restaurant with the same menu and tables under new ids and codes', async () => {
    const x = await restaurant();
    const made = await x.a.post(`/api/admin/restaurants/${x.id}/exports`);
    const zipRes = await fetch(`${s.url}/api/admin/restaurants/${x.id}/exports/${made.body.export.id}/download`, { headers: { cookie: [...x.a.cookies].map(([k, v]) => `${k}=${v}`).join('; ') } });
    const buf = Buffer.from(await zipRes.arrayBuffer());
    const code = rnd(4);
    const q = new URLSearchParams({ mode: 'clone', ownerEmail: `clone-${code.toLowerCase()}@example.test`, name: `Clone ${code}`, gstin: gstin(), codes: code });
    const res = await fetch(`${s.url}/api/admin/imports?${q}`, {
      method: 'POST', body: buf, headers: { 'content-type': 'application/zip', cookie: [...x.a.cookies].map(([k, v]) => `${k}=${v}`).join('; ') },
    });
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(201);
    expect(body.restaurantId).not.toBe(x.id);
    expect(body.inviteLink).toContain('/invite/');
    const db = getOwnerPool();
    const t = await db.query(`SELECT code FROM tables WHERE restaurant_id = $1`, [body.restaurantId]);
    expect(t.rows.map((r) => r.code)).toEqual([`${code}-T1`]);
    const items = await db.query(`SELECT name FROM menu_items WHERE restaurant_id = $1`, [body.restaurantId]);
    expect(items.rows.map((r) => r.name)).toEqual(['Lassi']);
    expect((await db.query(`SELECT count(*)::int n FROM bills WHERE restaurant_id = $1`, [body.restaurantId])).rows[0].n).toBe(0);
    // Move into the same server is refused: the restaurant is already here.
    const mv = await fetch(`${s.url}/api/admin/imports?${new URLSearchParams({ mode: 'move', ownerEmail: 'someone-new@example.test' })}`, {
      method: 'POST', body: buf, headers: { 'content-type': 'application/zip', cookie: [...x.a.cookies].map(([k, v]) => `${k}=${v}`).join('; ') },
    });
    expect(mv.status).toBe(409);
  });

  it('archive closes sign-in, tills and QR; delete has a 30-day window; remove for good needs the name and a fresh export', async () => {
    const x = await restaurant();
    const qr = `${x.code}-T1`;
    expect((await createClient(s.url).get(`/api/public/tables/${qr}/menu`)).status).toBe(200);
    expect((await x.a.post(`/api/admin/restaurants/${x.id}/archive`)).status).toBe(200);
    expect((await x.owner.get('/api/tables')).status).toBe(403);
    expect((await createClient(s.url).get(`/api/public/tables/${qr}/menu`)).status).toBe(404);
    resetSignInLimits();
    expect((await createClient(s.url).post('/api/auth/sign-in/email', { email: x.email, password: 'owner-pass-123' })).status).toBe(409);
    // Suspend/reactivate cannot reopen an archived restaurant.
    await x.a.post(`/api/admin/restaurants/${x.id}/reactivate`);
    expect((await getOwnerPool().query(`SELECT status FROM restaurants WHERE id = $1`, [x.id])).rows[0].status).toBe('archived');
    expect((await x.a.post(`/api/admin/restaurants/${x.id}/restore`)).status).toBe(200);
    expect((await createClient(s.url).get(`/api/public/tables/${qr}/menu`)).status).toBe(200);

    const del = await x.a.post(`/api/admin/restaurants/${x.id}/delete`);
    expect(del.status).toBe(200);
    expect(del.body.status).toBe('deleted');
    const early = await x.a.post(`/api/admin/restaurants/${x.id}/purge`, { confirmName: x.name });
    expect([early.status, early.body.error.code]).toEqual([409, 'in_window']);
    const later = new Date(Date.now() + 31 * 86400_000).toISOString();
    const noExport = await x.a.request('POST', `/api/admin/restaurants/${x.id}/purge`, { confirmName: x.name }, { 'x-tableos-now': later });
    expect([noExport.status, noExport.body.error.code]).toEqual([409, 'export_needed']);
    expect((await x.a.request('POST', `/api/admin/restaurants/${x.id}/exports`, {}, { 'x-tableos-now': later })).status).toBe(201);
    const wrong = await x.a.request('POST', `/api/admin/restaurants/${x.id}/purge`, { confirmName: 'nope' }, { 'x-tableos-now': later });
    expect(wrong.status).toBe(422);
    const gone = await x.a.request('POST', `/api/admin/restaurants/${x.id}/purge`, { confirmName: x.name }, { 'x-tableos-now': later });
    expect(gone.status, gone.text).toBe(200);
    const db = getOwnerPool();
    expect((await db.query(`SELECT count(*)::int n FROM restaurants WHERE id = $1`, [x.id])).rows[0].n).toBe(0);
    expect((await db.query(`SELECT count(*)::int n FROM menu_items WHERE restaurant_id = $1`, [x.id])).rows[0].n).toBe(0);
    expect((await db.query(`SELECT count(*)::int n FROM "user" WHERE email = $1`, [x.email])).rows[0].n).toBe(0);
    const kept = await db.query(`SELECT target, details FROM admin_audit_log WHERE action = 'restaurant.purged' AND details->>'restaurantId' = $1`, [x.id]);
    expect(kept.rows[0].target).toBe(x.name);
    expect(kept.rows[0].details.exportSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('support admins cannot export, delete or import', async () => {
    const x = await restaurant();
    resetSignInLimits();
    const sup = createClient(s.url);
    expect((await sup.post('/api/auth/sign-in/email', { email: 'support@tableos.test', password: 'demo-support-pass' })).status).toBe(200);
    expect((await sup.post('/api/auth/two-factor/verify-totp', { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) })).status).toBe(200);
    for (const p of ['exports', 'archive', 'delete', 'purge']) expect((await sup.post(`/api/admin/restaurants/${x.id}/${p}`)).status, p).toBe(403);
    expect((await sup.get(`/api/admin/restaurants/${x.id}/data`)).status).toBe(403);
  });

  it('move: an export brought into a server that does not have the restaurant keeps its ids, bills and codes; staff need new PINs', async () => {
    const x = await restaurant();
    const { buildExport, importExport } = await import('../ops/tenant-export.ts');
    const { deleteTenantRows } = await import('../ops/tenant-data.ts');
    const db = await getOwnerPool().connect();
    try {
      await db.query('BEGIN');
      const out = await buildExport(db, x.id, new Date());
      // Stand-in for "another server": the restaurant is not here any more.
      await deleteTenantRows(db, x.id);
      await db.query(`DELETE FROM restaurants WHERE id = $1`, [x.id]);
      const moved = await importExport(db, out.file, 'move');
      expect(moved.restaurantId).toBe(x.id);
      expect((await db.query(`SELECT code FROM outlets WHERE restaurant_id = $1`, [x.id])).rows[0].code).toBe(x.code);
      expect((await db.query(`SELECT name FROM menu_items WHERE restaurant_id = $1`, [x.id])).rows.map((r) => r.name)).toEqual(['Lassi']);
      const staff = await db.query(`SELECT active, user_id, pin_hash FROM staff WHERE restaurant_id = $1`, [x.id]);
      expect(staff.rows.every((r) => r.active === false && r.user_id === null && String(r.pin_hash).startsWith('reset-required:'))).toBe(true);
      await expect(importExport(db, out.file, 'move')).rejects.toThrow(/already on this server/);
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
  });
});
