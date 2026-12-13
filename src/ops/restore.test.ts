import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asAdmin } from '../db/tenant.ts';
import { localBackend, restoreRestaurant, runDrill, runExport } from './db-jobs.ts';
import { tenantTables } from './tenant-data.ts';

const url = process.env.DATABASE_URL;

describe.skipIf(!url)('restore tools', () => {
  const owner = new pg.Pool({ connectionString: url, max: 2 });
  const env = { ...process.env, BACKUP_BACKEND: 'local', BACKUP_DIR: mkdtempSync(path.join(tmpdir(), 'rs-')) };
  const b = localBackend(env);
  const scratch = `restore_src_${process.pid}`;
  let copyUrl = '';
  let rid = '';
  const code = 'R' + Math.random().toString(36).slice(2, 5).toUpperCase().replace(/[^A-Z]/g, 'Q');

  beforeAll(async () => {
    const n = Math.floor(Math.random() * 1e9).toString().padStart(9, '0');
    const p = {
      name: `Restore ${code}`, address: 'FC Road, Pune', gstin: `27REST${n}`, fssai: '12345678901234', outletCode: code,
      tables: [{ label: 'T1' }, { label: 'T2' }, { label: 'T3' }],
      categories: [{ name: 'Mains', items: [{ name: 'Dal', pricePaise: 15000, gstRate: 5 }, { name: 'Rice', pricePaise: 9000, gstRate: 5 }] }],
    };
    rid = (await asAdmin((db) => db.query('SELECT provision_restaurant($1, $2) AS id', [randomUUID(), JSON.stringify(p)]), owner)).rows[0].id;
    const x = await runExport(env, b);
    copyUrl = await b.restoreToScratch(x.location, scratch);
  }, 120_000);
  afterAll(async () => {
    await b.dropScratch(scratch);
    await owner.end();
  });

  it('orders restaurant tables parents first, from the catalog', async () => {
    const order = (await tenantTables(owner)).map((t) => t.name);
    for (const [parent, child] of [['outlets', 'tables'], ['menu_categories', 'menu_items'], ['orders', 'order_items'], ['bills', 'payments']]) {
      expect(order.indexOf(parent), `${parent} before ${child}`).toBeLessThan(order.indexOf(child));
    }
    expect(order).not.toContain('restaurants');
  });

  it('merge brings back deleted rows and keeps rows added since; replace makes it exactly as in the copy', async () => {
    const outlet = (await owner.query(`SELECT id FROM outlets WHERE restaurant_id = $1`, [rid])).rows[0].id;
    await owner.query(`DELETE FROM tables WHERE restaurant_id = $1 AND label IN ('T2', 'T3')`, [rid]);
    await owner.query(`INSERT INTO tables(restaurant_id, outlet_id, label, code) VALUES ($1, $2, 'T9', $3)`, [rid, outlet, `${code}-T9`]);
    const labels = async () => (await owner.query(`SELECT label FROM tables WHERE restaurant_id = $1 ORDER BY label`, [rid])).rows.map((r) => r.label);
    expect(await labels()).toEqual(['T1', 'T9']);

    const merged = await restoreRestaurant(env, rid, copyUrl, 'merge');
    expect(merged.outlets).toBe(1);
    expect(await labels()).toEqual(['T1', 'T2', 'T3', 'T9']);
    const epoch = (await owner.query(`SELECT sync_epoch FROM outlets WHERE id = $1`, [outlet])).rows[0].sync_epoch;
    expect(epoch).toBe(1);

    await restoreRestaurant(env, rid, copyUrl, 'replace');
    expect(await labels()).toEqual(['T1', 'T2', 'T3']);
    const run = await owner.query(`SELECT status, details FROM backup_runs WHERE kind = 'restore' AND details->>'restaurantId' = $1 ORDER BY started_at DESC LIMIT 1`, [rid]);
    expect(run.rows[0].status).toBe('ok');
    expect(run.rows[0].details.mode).toBe('replace');
  }, 60_000);

  it('a restore touches no other restaurant', async () => {
    const others = async () => (await owner.query(`SELECT count(*)::int n FROM tables WHERE restaurant_id <> $1`, [rid])).rows[0].n;
    const before = await others();
    await restoreRestaurant(env, rid, copyUrl, 'replace');
    expect(await others()).toBe(before);
  }, 60_000);

  it('restore drill copies, checks, records the time to a working copy and removes the copy', async () => {
    const d = await runDrill(env, b);
    expect(d.ok, JSON.stringify(d.checks)).toBe(true);
    expect(d.checks.map((c) => c.name)).toContain('Reports');
    expect(typeof d.rtoSeconds).toBe('number');
    const run = await owner.query(`SELECT status, details FROM backup_runs WHERE kind = 'drill' ORDER BY started_at DESC LIMIT 1`);
    expect(run.rows[0].details.rtoSeconds).toBeGreaterThanOrEqual(0);
    expect((await owner.query(`SELECT datname FROM pg_database WHERE datname LIKE 'drill_%'`)).rows).toEqual([]);
  }, 120_000);
});
