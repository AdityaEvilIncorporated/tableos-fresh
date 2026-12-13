import type pg from 'pg';

type Db = Pick<pg.PoolClient, 'query'>;
type Row = Record<string, unknown>;

export interface TableInfo {
  name: string;
  /** Primary key columns. */
  key: string[];
  /** Columns in table order, with their types. */
  columns: { name: string; type: string; nullable: boolean }[];
  /** Nullable foreign keys to other restaurant tables: inserted as NULL first, filled in afterwards. */
  late: { column: string; table: string }[];
}

/**
 * Every public table that holds restaurant data (has restaurant_id), in an order where parents come before
 * children by their NOT NULL foreign keys. Read from the catalog, so tables added by any branch are covered.
 */
export async function tenantTables(db: Db): Promise<TableInfo[]> {
  const t = await db.query<{ name: string }>(
    `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
        AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'restaurant_id' AND NOT a.attisdropped)
      ORDER BY c.relname`,
  );
  const names = new Set(t.rows.map((r) => r.name));
  const cols = await db.query<{ table: string; name: string; type: string; nullable: boolean }>(
    `SELECT c.relname AS table, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND a.attnum > 0 AND NOT a.attisdropped ORDER BY c.relname, a.attnum`,
  );
  const fks = await db.query<{ table: string; column: string; ref: string }>(
    `SELECT c.relname AS table, a.attname AS column, r.relname AS ref
       FROM pg_constraint k
       JOIN pg_class c ON c.oid = k.conrelid JOIN pg_class r ON r.oid = k.confrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
      WHERE k.contype = 'f' AND n.nspname = 'public' AND array_length(k.conkey, 1) = 1`,
  );
  const pks = await db.query<{ table: string; cols: string[] }>(
    `SELECT c.relname AS table, array_agg(a.attname::text ORDER BY array_position(k.conkey, a.attnum)) AS cols
       FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY(k.conkey)
      WHERE k.contype = 'p' AND n.nspname = 'public' GROUP BY c.relname`,
  );
  const info = new Map<string, TableInfo>();
  for (const name of names) {
    info.set(name, {
      name,
      key: pks.rows.find((p) => p.table === name)?.cols ?? [],
      columns: cols.rows.filter((c) => c.table === name).map(({ name: n, type, nullable }) => ({ name: n, type, nullable })),
      late: [],
    });
  }
  const deps = new Map<string, Set<string>>([...names].map((n) => [n, new Set<string>()]));
  for (const fk of fks.rows) {
    if (!names.has(fk.table) || !names.has(fk.ref) || fk.table === fk.ref) continue;
    const col = info.get(fk.table)!.columns.find((c) => c.name === fk.column)!;
    if (col.nullable) info.get(fk.table)!.late.push({ column: fk.column, table: fk.ref });
    else deps.get(fk.table)!.add(fk.ref);
  }
  // Kahn's algorithm; ties broken by name so the order is stable.
  const out: TableInfo[] = [];
  const done = new Set<string>();
  while (out.length < names.size) {
    const ready = [...names].filter((n) => !done.has(n) && [...deps.get(n)!].every((d) => done.has(d))).sort();
    if (!ready.length) throw new Error(`Restaurant tables have a NOT NULL foreign key cycle: ${[...names].filter((n) => !done.has(n)).join(', ')}`);
    for (const n of ready) {
      done.add(n);
      out.push(info.get(n)!);
    }
  }
  return out;
}

const q = (s: string) => `"${s.replace(/"/g, '""')}"`;

export interface TenantData {
  restaurant: Row;
  tables: Record<string, Row[]>;
}

/** Every row of one restaurant, read as the owner role (no RLS filtering needed: restaurant_id is matched). */
export async function readTenant(db: Db, restaurantId: string, tables?: TableInfo[]): Promise<TenantData> {
  tables ??= await tenantTables(db);
  const r = await db.query(`SELECT * FROM restaurants WHERE id = $1`, [restaurantId]);
  if (!r.rowCount) throw new Error(`Restaurant ${restaurantId} is not in this database.`);
  const out: Record<string, Row[]> = {};
  for (const t of tables) {
    const order = t.key.length ? ` ORDER BY ${t.key.map(q).join(', ')}` : '';
    out[t.name] = (await db.query(`SELECT * FROM ${q(t.name)} WHERE restaurant_id = $1${order}`, [restaurantId])).rows;
  }
  return { restaurant: r.rows[0], tables: out };
}

const jsonish = (v: unknown) => (v !== null && typeof v === 'object' && !(v instanceof Date) && !Buffer.isBuffer(v) ? JSON.stringify(v) : v);

/** Insert rows (late foreign keys as NULL); returns the rows' late values to set afterwards. */
async function insertRows(db: Db, t: TableInfo, rows: Row[], onConflict: 'nothing' | 'error') {
  const cols = t.columns.map((c) => c.name);
  const late = new Set(t.late.map((l) => l.column));
  const pending: Row[] = [];
  for (let i = 0; i < rows.length; i += 200) {
    const chunk = rows.slice(i, i + 200);
    const params: unknown[] = [];
    // A column the copy does not have (older export) takes its default.
    const values = chunk.map((row) => `(${cols.map((c) => {
      if (!(c in row) && !late.has(c)) return 'DEFAULT';
      params.push(late.has(c) ? null : jsonish(row[c] ?? null));
      return `$${params.length}`;
    }).join(', ')})`);
    const conflict = onConflict === 'nothing' ? ` ON CONFLICT${t.key.length ? ` (${t.key.map(q).join(', ')})` : ''} DO NOTHING` : '';
    await db.query(`INSERT INTO ${q(t.name)} (${cols.map(q).join(', ')}) VALUES ${values.join(', ')}${conflict}`, params);
    for (const row of chunk) if (t.late.some((l) => row[l.column] !== null && row[l.column] !== undefined)) pending.push(row);
  }
  return pending;
}

async function fillLate(db: Db, t: TableInfo, rows: Row[], onlyWhereNull: boolean) {
  for (const row of rows) {
    const set = t.late.filter((l) => row[l.column] !== null && row[l.column] !== undefined);
    if (!set.length || !t.key.length) continue;
    const params = [...t.key.map((k) => row[k]), ...set.map((l) => row[l.column])];
    const where = t.key.map((k, i) => `${q(k)} = $${i + 1}`).join(' AND ');
    const guard = onlyWhereNull ? ` AND ${set.map((l) => `${q(l.column)} IS NULL`).join(' AND ')}` : '';
    await db.query(`UPDATE ${q(t.name)} SET ${set.map((l, i) => `${q(l.column)} = $${t.key.length + i + 1}`).join(', ')} WHERE ${where}${guard}`, params);
  }
}

/** Rows in tables without restaurant_id that point at a restaurant's rows (e.g. sync_receipts → terminals). */
async function globalDependents(db: Db, tenant: Set<string>) {
  const r = await db.query<{ table: string; column: string; ref: string }>(
    `SELECT c.relname AS table, a.attname AS column, rf.relname AS ref
       FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_class rf ON rf.oid = k.confrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
      WHERE k.contype = 'f' AND n.nspname = 'public' AND array_length(k.conkey, 1) = 1 AND k.confdeltype = 'a'`,
  );
  return r.rows.filter((x) => !tenant.has(x.table) && tenant.has(x.ref) && x.ref !== 'restaurants');
}

/** Delete every row of a restaurant except its restaurants row, children first. Global rows pointing at them go too. */
export async function deleteTenantRows(db: Db, restaurantId: string, tables?: TableInfo[]) {
  tables ??= await tenantTables(db);
  const names = new Set(tables.map((t) => t.name));
  for (const t of tables) {
    if (t.late.length) await db.query(`UPDATE ${q(t.name)} SET ${t.late.map((l) => `${q(l.column)} = NULL`).join(', ')} WHERE restaurant_id = $1`, [restaurantId]);
  }
  for (const g of await globalDependents(db, names)) {
    await db.query(`DELETE FROM ${q(g.table)} WHERE ${q(g.column)} IN (SELECT id FROM ${q(g.ref)} WHERE restaurant_id = $1)`, [restaurantId]);
  }
  const counts: Record<string, number> = {};
  for (const t of [...tables].reverse()) {
    counts[t.name] = (await db.query(`DELETE FROM ${q(t.name)} WHERE restaurant_id = $1`, [restaurantId])).rowCount ?? 0;
  }
  return counts;
}

/**
 * Put a restaurant's data back from a copy (a point-in-time clone or a backup), in the caller's transaction.
 * - merge: add rows that are missing; rows that exist now are kept as they are (undo an accidental delete).
 * - replace: make the restaurant exactly as in the copy; rows added since are removed.
 * Returns row counts per table. Bump the outlets' sync epoch afterwards so hubs send their rows again.
 */
export async function restoreTenant(db: Db, data: TenantData, mode: 'merge' | 'replace') {
  const tables = await tenantTables(db);
  const rid = data.restaurant.id as string;
  const exists = await db.query(`SELECT 1 FROM restaurants WHERE id = $1`, [rid]);
  if (!exists.rowCount) {
    const known = new Set((await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'restaurants'`)).rows.map((r) => r.column_name));
    const rcols = Object.keys(data.restaurant).filter((c) => known.has(c));
    await db.query(`INSERT INTO restaurants (${rcols.map(q).join(', ')}) VALUES (${rcols.map((_c, i) => `$${i + 1}`).join(', ')})`, rcols.map((c) => jsonish(data.restaurant[c])));
  } else if (mode === 'replace') {
    const rcols = Object.keys(data.restaurant).filter((c) => c !== 'id');
    await db.query(`UPDATE restaurants SET ${rcols.map((c, i) => `${q(c)} = $${i + 2}`).join(', ')} WHERE id = $1`, [rid, ...rcols.map((c) => jsonish(data.restaurant[c]))]);
  }
  if (mode === 'replace') await deleteTenantRows(db, rid, tables);
  const counts: Record<string, number> = {};
  const late: [TableInfo, Row[]][] = [];
  for (const t of tables) {
    const rows = data.tables[t.name] ?? [];
    counts[t.name] = rows.length;
    if (!rows.length) continue;
    late.push([t, await insertRows(db, t, rows, mode === 'merge' ? 'nothing' : 'error')]);
  }
  for (const [t, rows] of late) await fillLate(db, t, rows, mode === 'merge');
  return counts;
}

/** Tell the restaurant's hubs to send their rows again from `since` (see SyncClient). Returns outlets bumped. */
export async function bumpSyncEpoch(db: Db, since: Date, restaurantId?: string, outletId?: string) {
  const r = await db.query(
    `UPDATE outlets SET sync_epoch = sync_epoch + 1, sync_epoch_since = $1, updated_at = now()
      WHERE ($2::uuid IS NULL OR restaurant_id = $2) AND ($3::uuid IS NULL OR id = $3) RETURNING id`,
    [since.toISOString(), restaurantId ?? null, outletId ?? null],
  );
  return r.rowCount ?? 0;
}
