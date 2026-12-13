import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashPassword, symmetricEncrypt } from 'better-auth/crypto';
import pg from 'pg';
import { hashPin, pinLookup } from '../core/pin.ts';
import { authSecret } from '../server/auth.ts';
import { migrate } from './migrate.ts';
import { ADMIN_TOTP_RAW, SEED, SEED_ADMIN, SEED_SUPPORT_ADMIN, SEED_AGENT_ADMIN, ids, seedPinKey, sha256, type SeedOutlet } from './seed-data.ts';

type Db = Pick<pg.ClientBase, 'query'>;

async function upsertUser(db: Db, u: { email: string; password: string; name: string; role: 'admin' | 'owner'; twoFactor?: boolean }) {
  const id = ids.user(u.email);
  const inserted = await db.query(
    `INSERT INTO "user"(id, name, email, "emailVerified", "twoFactorEnabled", role) VALUES ($1,$2,$3,true,$4,$5)
     ON CONFLICT DO NOTHING`,
    [id, u.name, u.email, u.twoFactor ?? false, u.role],
  );
  if (inserted.rowCount) {
    await db.query(
      `INSERT INTO account(id, "accountId", "providerId", "userId", password, "updatedAt") VALUES ($1,$2,'credential',$2,$3,now())
       ON CONFLICT DO NOTHING`,
      [ids.user(`${u.email}:account`), id, await hashPassword(u.password)],
    );
  }
  return id;
}

async function seedAdmin(db: Db) {
  for (const [admin, role] of [[SEED_ADMIN, 'super_admin'], [SEED_SUPPORT_ADMIN, 'support'], [SEED_AGENT_ADMIN, 'agent']] as const) {
    const userId = await upsertUser(db, { ...admin, role: 'admin', twoFactor: true });
    // The TOTP secret is encrypted with BETTER_AUTH_SECRET, which is new for every run: refresh it each time.
    const key = authSecret();
    const secret = await symmetricEncrypt({ key, data: ADMIN_TOTP_RAW });
    const backupCodes = await symmetricEncrypt({ key, data: '[]' });
    await db.query(
      `INSERT INTO "twoFactor"(id, secret, "backupCodes", "userId", verified, "failedVerificationCount") VALUES ($1,$2,$3,$4,true,0)
       ON CONFLICT (id) DO UPDATE SET secret = EXCLUDED.secret, "backupCodes" = EXCLUDED."backupCodes"`,
      [ids.user(`${admin.email}:totp`), secret, backupCodes, userId],
    );
    // Seeding again puts the role back and turns the account on.
    await db.query(
      `INSERT INTO admin_accounts(user_id, role) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET role = $2, disabled_at = NULL, updated_at = now()`,
      [userId, role],
    );
  }
}

export async function seedOutlet(db: Db, s: SeedOutlet) {
  const o = s.key;
  const rid = ids.restaurant(s.restaurantKey ?? o);
  const oid = ids.outlet(o);
  const pinKey = seedPinKey(o);
  await db.query(
    `INSERT INTO restaurants(id, name, address, gstin, fssai, status) VALUES ($1,$2,$3,$4,$5,'active') ON CONFLICT DO NOTHING`,
    [rid, s.restaurant.name, s.restaurant.address, s.restaurant.gstin, s.restaurant.fssai],
  );
  await db.query(
    `INSERT INTO outlets(id, restaurant_id, code, name, printer_mode, pin_key) VALUES ($1,$2,$3,$4,'virtual',$5) ON CONFLICT DO NOTHING`,
    [oid, rid, s.outlet.code, s.outlet.name, pinKey],
  );
  // Seeded outlets start as browser-POS outlets: release any Windows app a test connected.
  await db.query(`UPDATE outlets SET hub_terminal_id = NULL WHERE id = $1 AND hub_terminal_id IS NOT NULL`, [oid]);
  await db.query(`UPDATE terminals SET revoked_at = now() WHERE outlet_id = $1 AND kind = 'hub' AND revoked_at IS NULL`, [oid]);

  const staff: { name: string; role: string; pin: string; userId?: string }[] = [...s.staff];
  if (s.owner) {
    const userId = await upsertUser(db, { email: s.owner.email, password: s.owner.password, name: s.owner.name, role: 'owner' });
    await db.query(`INSERT INTO restaurant_members(user_id, restaurant_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [userId, rid]);
    staff.unshift({ name: s.owner.staffName, role: 'owner', pin: s.owner.pin, userId });
  }
  for (const m of staff) {
    const id = ids.staff(o, m.name);
    const exists = await db.query('SELECT 1 FROM staff WHERE id = $1', [id]);
    if (exists.rowCount) continue; // keep the existing hash: re-seeding changes nothing
    await db.query(
      `INSERT INTO staff(id, restaurant_id, outlet_id, name, role, pin_hash, pin_lookup, user_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT DO NOTHING`,
      [id, rid, oid, m.name, m.role, await hashPin(m.pin), pinLookup(m.pin, pinKey), m.userId ?? null],
    );
  }

  for (const [i, t] of s.tables.entries()) {
    await db.query(
      `INSERT INTO tables(id, restaurant_id, outlet_id, label, seats, code, position) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
      [ids.table(o, t.label), rid, oid, t.label, t.seats, `${s.outlet.code}-${t.label}`, i],
    );
  }
  for (const [i, c] of s.categories.entries()) {
    await db.query(
      `INSERT INTO menu_categories(id, restaurant_id, outlet_id, name, position) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
      [ids.category(o, c), rid, oid, c, i],
    );
  }
  for (const [i, it] of s.items.entries()) {
    await db.query(
      `INSERT INTO menu_items(id, restaurant_id, outlet_id, category_id, name, price_paise, gst_rate, out_of_stock, position)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
      [ids.item(o, it.name), rid, oid, ids.category(o, it.category), it.name, it.pricePaise, it.gstRate, it.outOfStock ?? false, i],
    );
    for (const [j, v] of (it.variants ?? []).entries()) {
      await db.query(
        `INSERT INTO item_variants(id, restaurant_id, outlet_id, item_id, name, price_paise, position) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
        [ids.variant(o, it.name, v.name), rid, oid, ids.item(o, it.name), v.name, v.pricePaise, j],
      );
    }
    for (const [j, a] of (it.addons ?? []).entries()) {
      await db.query(
        `INSERT INTO item_addons(id, restaurant_id, outlet_id, item_id, name, price_paise, position) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
        [ids.addon(o, it.name, a.name), rid, oid, ids.item(o, it.name), a.name, a.pricePaise, j],
      );
    }
  }
  for (const inv of s.invitations) {
    await db.query(
      `INSERT INTO invitations(id, restaurant_id, email, token_hash, expires_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
      [ids.invitation(o, inv.email), rid, inv.email, sha256(inv.token), inv.expiresAt],
    );
  }
}

/** Migrate, then load the seed contract (docs/seed.md). Safe to run again: it changes no row counts. */
export async function seed(url = process.env.DATABASE_URL ?? process.env.ADMIN_DATABASE_URL) {
  await migrate(url);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(4271002)');
    await seedAdmin(client);
    for (const s of SEED) await seedOutlet(client, s);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  seed()
    .then(() => console.log('Seed complete.'))
    .catch((e) => {
      console.error(`Seed failed: ${e.message}`);
      process.exit(1);
    });
}
