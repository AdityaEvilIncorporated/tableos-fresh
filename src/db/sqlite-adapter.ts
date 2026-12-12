import { randomUUID } from 'node:crypto';
import type { SqliteDb } from './sqlite.ts';

/**
 * Runs the services' PostgreSQL-flavoured SQL on the hub's SQLite database, so every
 * service is written once. Only the small set of constructs the services use is translated:
 * $n parameters, ::casts, now(), = ANY($n), FOR UPDATE, and ids filled in on INSERT.
 */
export interface QueryResult<R = any> {
  rows: R[];
  rowCount: number;
}
export interface SqlRunner {
  query<R = any>(sql: string, params?: unknown[]): Promise<QueryResult<R>>;
}
export interface SqliteTx extends SqlRunner {
  /** Work to run after COMMIT, outside the write lock (for example printing over the network). */
  afterCommit: (() => Promise<void>)[];
}

const BOOL_COLUMNS = new Set(['active', 'out_of_stock', 'is_reprint']);
const JSON_COLUMNS = new Set(['addons_json', 'items_json', 'details']);
const NOW = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;
const NO_ID_TABLES = new Set(['invoice_counters', 'ticket_counters', 'hub_meta', 'sync_queue', 'schema_migrations']);

const cache = new Map<string, string>();
export function translate(sql: string): string {
  const hit = cache.get(sql);
  if (hit) return hit;
  let s = sql
    .replace(/=\s*ANY\(\$(\d+)(::[a-z]+\[\])?\)/gi, 'IN (SELECT value FROM json_each(@p$1))')
    .replace(/::(uuid|text|int|integer|bigint|jsonb|json|numeric|boolean)(\[\])?/gi, '')
    .replace(/\$(\d+)/g, '@p$1')
    .replace(/\bnow\(\)/gi, NOW)
    .replace(/\bgreatest\(/gi, 'max(')
    .replace(/\bleast\(/gi, 'min(')
    .replace(/\s+FOR UPDATE( SKIP LOCKED)?/gi, '');
  cache.set(sql, s);
  return s;
}

/** INSERTs into tables keyed by a uuid get one when the statement does not name `id`. */
function withId(sql: string): string {
  const m = /^\s*INSERT\s+INTO\s+(\w+)\s*\(([^)]*)\)\s*VALUES\s*\(/i.exec(sql);
  if (!m || NO_ID_TABLES.has(m[1])) return sql;
  const cols = m[2].split(',').map((c) => c.trim());
  if (cols.includes('id')) return sql;
  const at = m[0].length;
  const head = sql.slice(0, at).replace(/\(([^)]*)\)\s*VALUES\s*\($/i, (_x, c: string) => `(id, ${c}) VALUES (`);
  return `${head}'${randomUUID()}', ${sql.slice(at)}`;
}

function param(v: unknown): unknown {
  if (v === undefined || v === null) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.from(v);
  if (Array.isArray(v) || (typeof v === 'object' && v !== null)) return JSON.stringify(v);
  return v;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
function row(r: Record<string, unknown>) {
  for (const k of Object.keys(r)) {
    const v = r[k];
    if (v === null) continue;
    if (BOOL_COLUMNS.has(k)) r[k] = v === 1 || v === true || v === '1';
    else if (JSON_COLUMNS.has(k) && typeof v === 'string') r[k] = JSON.parse(v);
    else if (k.endsWith('_at') && typeof v === 'string' && ISO.test(v)) r[k] = new Date(v);
  }
  return r;
}

/** Run one statement. Errors keep the PostgreSQL unique-violation code so services map them the same way. */
export function runSql(db: SqliteDb, sql: string, params: unknown[] = []): QueryResult {
  const text = withId(translate(sql));
  const args: Record<string, unknown> = {};
  params.forEach((p, i) => {
    if (new RegExp(`@p${i + 1}\\b`).test(text)) args[`p${i + 1}`] = param(p);
  });
  try {
    const stmt = db.prepare(text);
    if (stmt.reader) {
      const rows = (Object.keys(args).length ? stmt.all(args) : stmt.all()) as Record<string, unknown>[];
      return { rows: rows.map(row), rowCount: rows.length };
    }
    const info = Object.keys(args).length ? stmt.run(args) : stmt.run();
    return { rows: [], rowCount: info.changes };
  } catch (e) {
    const err = e as Error & { code?: string };
    if (err.code === 'SQLITE_CONSTRAINT_UNIQUE' || err.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') Object.assign(err, { code: '23505', sqliteCode: err.code });
    throw err;
  }
}

/**
 * One writer at a time: transactions queue on a promise chain and run as BEGIN IMMEDIATE.
 * Services await between statements, so the chain is what keeps two requests from interleaving.
 */
export class SqliteStore implements SqlRunner {
  private chain: Promise<unknown> = Promise.resolve();
  /** Replaced when a backup is restored. */
  constructor(public db: SqliteDb) {}

  /** Wait for queued transactions to finish. */
  drain(): Promise<void> {
    return this.tx(async () => undefined);
  }

  async query<R = any>(sql: string, params: unknown[] = []): Promise<QueryResult<R>> {
    return runSql(this.db, sql, params) as QueryResult<R>;
  }

  tx<T>(fn: (tx: SqliteTx) => Promise<T>): Promise<T> {
    const run = async () => {
      const tx: SqliteTx = { afterCommit: [], query: async (sql, params) => runSql(this.db, sql, params ?? []) as never };
      this.db.exec('BEGIN IMMEDIATE');
      let out: T;
      try {
        out = await fn(tx);
        this.db.exec('COMMIT');
      } catch (e) {
        if (this.db.inTransaction) this.db.exec('ROLLBACK');
        throw e;
      }
      return { out, after: tx.afterCommit };
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p.then(async ({ out, after }) => {
      for (const f of after) await f();
      return out;
    });
  }
}
