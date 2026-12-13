import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { businessDate } from '../core/clock.ts';
import { issueBill, recordPayment } from '../services/billing.ts';
import { addItem, sendToKitchen, type OrderScope } from '../services/orders.ts';
import { closeShift, currentShift, openShift } from '../services/shifts.ts';
import { addDays } from '../services/summary.ts';
import { FEATURES, levelFeatures, packFeatures } from '../shared/features.ts';
import { SAMPLE } from './demo-data.ts';
import { migrate } from './migrate.ts';
import { seedOutlet } from './seed.ts';
import { ids, seedId, sha256, type Role, type SeedItem, type SeedOutlet } from './seed-data.ts';

/**
 * The max features demo (owner decision, 13 Dec 2026: build and test for the biggest restaurants first):
 * Grand Pavilion, three outlets at Level 5 (Automated) with every pack on (Cafe, Outlet, Bar), many tills,
 * many staff and, with `npm run db:max -- --days 7`, heavy order volume. Separate from the seed contract
 * (docs/seed.md); tests load it with seedMax(), which is safe to run again.
 */
export const MAX_KEY = 'GPA';
export const MAX_OUTLETS = ['GPA', 'GPB', 'GPC'] as const;
export const MAX_OWNER = { email: 'owner@grandpavilion.test', password: 'grand-owner-pass', name: 'Anika Rao', staffName: 'Anika', pin: '5555' };
export const MAX_PACKS = ['cafe', 'outlet', 'bar'] as const;
export const MAX_TILLS_PER_OUTLET = 8;

const AREAS: Record<(typeof MAX_OUTLETS)[number], { name: string; address: string }> = {
  GPA: { name: 'Grand Pavilion Colaba', address: '7 Apollo Bunder, Colaba, Mumbai 400001' },
  GPB: { name: 'Grand Pavilion Bandra', address: '22 Hill Road, Bandra West, Mumbai 400050' },
  GPC: { name: 'Grand Pavilion Powai', address: '4 Hiranandani Gardens, Powai, Mumbai 400076' },
};

const item = (name: string, category: string, rupees: number, extra: Partial<SeedItem> = {}): SeedItem => ({
  name, category, pricePaise: rupees * 100, gstRate: 5, ...extra,
});

/** Category → kitchen station code. */
export const MAX_STATIONS: { code: string; name: string; categories: string[] }[] = [
  { code: 'kitchen', name: 'Kitchen', categories: ['Starters', 'Main Course', 'Rice and Biryani', 'South Indian', 'Desserts'] },
  { code: 'tandoor', name: 'Tandoor', categories: ['Tandoor', 'Breads'] },
  { code: 'cafe', name: 'Cafe counter', categories: ['Coffee and Bakes', 'Beverages'] },
  { code: 'bar', name: 'Bar', categories: ['Bar'] },
];

const MENU: SeedItem[] = [
  ...SAMPLE.items,
  item('Cappuccino', 'Coffee and Bakes', 180, { gstRate: 18, variants: [{ name: 'Regular', pricePaise: 18000 }, { name: 'Large', pricePaise: 22000 }] }),
  item('Cafe Latte', 'Coffee and Bakes', 190, { gstRate: 18, addons: [{ name: 'Oat milk', pricePaise: 5000 }, { name: 'Extra shot', pricePaise: 4000 }] }),
  item('Butter Croissant', 'Coffee and Bakes', 150),
  item('Blueberry Muffin', 'Coffee and Bakes', 140),
  item('Virgin Mojito', 'Bar', 220, { gstRate: 18 }),
  item('Spiced Guava Cooler', 'Bar', 240, { gstRate: 18 }),
  item('Tonic and Bitters', 'Bar', 200, { gstRate: 18 }),
];

const pin = (base: number, i: number) => String(base + i);

/** Each outlet: the owner, 2 managers, 6 cashiers, 14 waiters and 4 kitchen staff; 40 tables. */
function outletSeed(code: (typeof MAX_OUTLETS)[number], n: number): SeedOutlet {
  const people = (role: Role, names: string[], base: number) => names.map((name, i) => ({ name, role, pin: pin(base, i + 1) }));
  const suffix = n === 0 ? '' : ` ${code.slice(2)}`;
  return {
    key: code,
    restaurantKey: MAX_KEY,
    restaurant: { name: 'Grand Pavilion', address: AREAS.GPA.address, gstin: '27AAGCG4821M1Z2', fssai: '11524998000456' },
    outlet: { code, name: AREAS[code].name },
    owner: MAX_OWNER,
    staff: [
      ...people('manager', ['Dev', 'Farah'].map((x) => x + suffix), 2000),
      ...people('cashier', ['Isha', 'Kunal', 'Leena', 'Manav', 'Nisha', 'Pranav'].map((x) => x + suffix), 3000),
      ...people('waiter', ['Om', 'Pooja', 'Qasim', 'Ritu', 'Sahil', 'Tara', 'Uday', 'Vani', 'Wasim', 'Yash', 'Zoya', 'Aman', 'Bela', 'Chirag'].map((x) => x + suffix), 4000),
      ...people('kitchen', ['Kiran', 'Lakshmi', 'Mohan', 'Neel'].map((x) => x + suffix), 6000),
    ],
    tables: [
      ...Array.from({ length: 30 }, (_, i) => ({ label: `T${i + 1}`, seats: 4 })),
      ...Array.from({ length: 6 }, (_, i) => ({ label: `F${i + 1}`, seats: 6 })),
      ...Array.from({ length: 4 }, (_, i) => ({ label: `P${i + 1}`, seats: 10 })),
    ],
    categories: [...SAMPLE.categories, 'Coffee and Bakes', 'Bar'],
    items: MENU,
    invitations: [],
  };
}

export const MAX_SEED: SeedOutlet[] = MAX_OUTLETS.map((c, i) => outletSeed(c, i));

type Db = pg.ClientBase;

/** Load (or top up) the max features restaurant. Changes nothing when it is already there. */
export async function seedMaxInto(db: Db, now = new Date()) {
  const rid = ids.restaurant(MAX_KEY);
  for (const s of MAX_SEED) await seedOutlet(db, s);
  for (const s of MAX_SEED) {
    const oid = ids.outlet(s.key);
    for (const [i, st] of MAX_STATIONS.entries()) {
      await db.query(
        `INSERT INTO kitchen_stations(restaurant_id, outlet_id, code, name, position)
         SELECT $1, $2, $3, $4, $5 WHERE NOT EXISTS (SELECT 1 FROM kitchen_stations WHERE outlet_id = $2 AND code = $3)`,
        [rid, oid, st.code, st.name, i],
      );
      await db.query(`UPDATE menu_categories SET station = $3 WHERE outlet_id = $1 AND name = ANY($2) AND station <> $3`, [oid, st.categories, st.code]);
    }
    for (let t = 1; t <= MAX_TILLS_PER_OUTLET; t++) {
      await db.query(
        `INSERT INTO terminals(id, restaurant_id, outlet_id, kind, name, token_hash, last_seen_at) VALUES ($1, $2, $3, 'browser', $4, $5, $6)
         ON CONFLICT DO NOTHING`,
        [seedId(`${s.key}:till:${t}`), rid, oid, `Till ${t}`, sha256(`max-demo-till:${s.key}:${t}`), now],
      );
    }
  }
  // Level 5 with every pack, on the Chain plan, paid up for a month.
  await db.query(`UPDATE restaurants SET level_id = 'level_5', business_type = 'fine_dining', feature_version = feature_version + 1 WHERE id = $1 AND level_id IS DISTINCT FROM 'level_5'`, [rid]);
  await db.query(
    `INSERT INTO subscriptions(restaurant_id, plan_id, status, current_period_end) VALUES ($1, 'chain', 'active', $2) ON CONFLICT (restaurant_id) DO NOTHING`,
    [rid, new Date(now.getTime() + 30 * 86_400_000)],
  );
  for (const p of MAX_PACKS) {
    await db.query(
      `INSERT INTO restaurant_addons(restaurant_id, addon_key, approved_by, started_at)
       SELECT $1, $2, 'max-features demo', $3 WHERE NOT EXISTS (SELECT 1 FROM restaurant_addons WHERE restaurant_id = $1 AND addon_key = $2 AND ends_at IS NULL)`,
      [rid, p, now],
    );
  }
  // Everything else that is built: usage add-ons as add-ons, optional features by an override.
  const covered = new Set([...levelFeatures(5), ...MAX_PACKS.flatMap((p) => packFeatures(p))]);
  for (const f of FEATURES.filter((x) => x.built && !covered.has(x.key))) {
    if (f.usageAddon) {
      await db.query(
        `INSERT INTO restaurant_addons(restaurant_id, addon_key, approved_by, started_at)
         SELECT $1, $2, 'max-features demo', $3 WHERE NOT EXISTS (SELECT 1 FROM restaurant_addons WHERE restaurant_id = $1 AND addon_key = $2 AND ends_at IS NULL)`,
        [rid, f.key, now],
      );
    } else {
      await db.query(
        `INSERT INTO feature_overrides(restaurant_id, outlet_id, feature_key, enabled, reason, created_by) VALUES ($1, NULL, $2, true, 'Max features demo: everything on', 'max-features demo')
         ON CONFLICT DO NOTHING`,
        [rid, f.key],
      );
    }
  }
  return { restaurantId: rid, outletIds: MAX_OUTLETS.map((c) => ids.outlet(c)) };
}

/**
 * Put the max features restaurant back to Level 5 with every pack and no switch-offs or overrides,
 * after a test moved it to another level.
 */
export async function resetMaxFeatures(db: Db, now = new Date()) {
  const rid = ids.restaurant(MAX_KEY);
  await db.query(`DELETE FROM feature_settings WHERE restaurant_id = $1`, [rid]);
  await db.query(`DELETE FROM feature_overrides WHERE restaurant_id = $1`, [rid]);
  await db.query(`DELETE FROM restaurant_addons WHERE restaurant_id = $1 AND ends_at IS NOT NULL`, [rid]);
  await db.query(`UPDATE restaurants SET level_id = 'level_5', business_type = 'fine_dining', feature_version = feature_version + 1 WHERE id = $1`, [rid]);
  await seedMaxInto(db, now);
}

export async function seedMax(url = process.env.ADMIN_DATABASE_URL ?? process.env.DATABASE_URL, opts: { days?: number; billsPerDay?: number; today?: string } = {}) {
  await migrate(url);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(4271004)');
    const out = await seedMaxInto(client);
    let bills = 0;
    if (opts.days) {
      const today = opts.today ?? businessDate(new Date());
      const had = await client.query(`SELECT 1 FROM orders WHERE restaurant_id = $1 LIMIT 1`, [out.restaurantId]);
      if (!had.rowCount) {
        const rnd = prng(20261213);
        for (let d = opts.days; d >= 1; d--) for (const code of MAX_OUTLETS) bills += await busyDay(client, code, addDays(today, -d), opts.billsPerDay ?? 120, rnd);
      }
    }
    await client.query('COMMIT');
    return { ...out, bills };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

function prng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)), pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)] };
}

/** A busy day at one outlet: a shift, `bills` table visits across every station, paid by UPI, cash or card. */
async function busyDay(db: Db, code: (typeof MAX_OUTLETS)[number], date: string, bills: number, rnd: ReturnType<typeof prng>) {
  const s = MAX_SEED.find((x) => x.key === code)!;
  const scope = (name: string, role: Role, now: Date): OrderScope => ({
    restaurantId: ids.restaurant(MAX_KEY), outletId: ids.outlet(code), restaurantStatus: 'active',
    staffId: ids.staff(code, name), staffName: name, staffRole: role as OrderScope['staffRole'], now,
  });
  const at = (mins: number) => new Date(Date.parse(`${date}T00:00:00+05:30`) + mins * 60_000);
  const cashiers = s.staff.filter((x) => x.role === 'cashier');
  const waiters = s.staff.filter((x) => x.role === 'waiter');
  await openShift(db, scope(cashiers[0].name, 'cashier', at(10 * 60)), { openingCash: 500000 });
  const items = MENU.filter((x) => !x.outOfStock);
  for (let v = 0; v < bills; v++) {
    const start = 11 * 60 + Math.floor((v / bills) * 12 * 60);
    const table = s.tables[v % s.tables.length];
    const tableId = ids.table(code, table.label);
    const w = scope(rnd.pick(waiters).name, 'waiter', at(start));
    for (let k = rnd.int(3, 7); k > 0; k--) {
      const it = rnd.pick(items);
      const body: Record<string, unknown> = { menuItemId: ids.item(code, it.name), qty: rnd.int(1, 3) };
      if (it.variants?.length) body.variantId = ids.variant(code, it.name, rnd.pick(it.variants).name);
      await addItem(db, w, tableId, body);
    }
    await sendToKitchen(db, w, tableId);
    const c = scope(rnd.pick(cashiers).name, 'cashier', at(start + 40));
    const { bill } = await issueBill(db, c, tableId, {});
    const r = rnd.next();
    const method = r < 0.55 ? 'upi' : r < 0.8 ? 'card' : 'cash';
    await recordPayment(db, c, bill.id, method === 'cash' ? { method, received: Math.ceil(bill.total / 10000) * 10000 } : { method, reference: `${method.toUpperCase()}${rnd.int(100000, 999999)}` });
  }
  const close = scope(cashiers[0].name, 'cashier', at(23 * 60 + 50));
  await closeShift(db, close, { countedCash: (await currentShift(db, close.outletId))!.expected });
  return bills;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? Number(process.argv[i + 1]) : undefined;
  };
  seedMax(undefined, { days: arg('days'), billsPerDay: arg('bills') })
    .then((r) => console.log(`Max features demo loaded: Grand Pavilion (GPA, GPB, GPC) at Level 5 with every pack${r.bills ? `, ${r.bills} bills` : ''}. Sign in as ${MAX_OWNER.email}.`))
    .catch((e) => {
      console.error(`Max demo seed failed: ${e.message}`);
      process.exit(1);
    });
}
