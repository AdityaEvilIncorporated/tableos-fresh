import pg from 'pg';
import { hubContext } from './context.ts';

// bigint (int8) columns hold paise; sums stay far below 2^53, so return numbers.
pg.types.setTypeParser(20, (v) => Number(v));

let ownerPool: pg.Pool | undefined;
let appPool: pg.Pool | undefined;

/**
 * Connections per server instance. Cloud SQL db-g1-small allows 50 in total; at 4 Cloud Run instances
 * 4 × (6 + 3) = 36 leaves room for the migration job, the backup verify job and Cloud SQL Studio.
 */
export const POOL_DEFAULTS = { app: 6, owner: 3, idleTimeoutMillis: 10_000 };

/**
 * Query timeouts (C5). A till request never needs more than a few seconds; a stuck query is cancelled instead of
 * holding a connection. The owner pool runs admin work and exports, so it gets longer. A transaction left open is
 * closed by the server after a minute.
 */
export const TIMEOUT_DEFAULTS = { appStatementMs: 15_000, ownerStatementMs: 120_000, idleInTransactionMs: 60_000 };

export function timeouts(env: NodeJS.ProcessEnv = process.env) {
  return {
    app: envInt('DB_STATEMENT_TIMEOUT_MS', TIMEOUT_DEFAULTS.appStatementMs, env),
    owner: envInt('DB_OWNER_STATEMENT_TIMEOUT_MS', TIMEOUT_DEFAULTS.ownerStatementMs, env),
    idleInTransaction: envInt('DB_IDLE_IN_TRANSACTION_MS', TIMEOUT_DEFAULTS.idleInTransactionMs, env),
  };
}

function envInt(name: string, fallback: number, env: NodeJS.ProcessEnv = process.env) {
  const v = Number(env[name]);
  return Number.isInteger(v) && v > 0 ? v : fallback;
}

export function poolSizes(env = process.env) {
  return {
    app: envInt('DB_POOL_APP', POOL_DEFAULTS.app, env),
    owner: envInt('DB_POOL_OWNER', POOL_DEFAULTS.owner, env),
  };
}

/** Owner connection: migrations, seed, sign-in sessions; control center work goes through asAdmin(). */
export function getOwnerPool(): pg.Pool {
  // On the outlet hub every lookup goes to its SQLite database.
  const hub = hubContext();
  if (hub) return hub.store as unknown as pg.Pool;
  ownerPool ??= new pg.Pool({
    connectionString: process.env.DATABASE_URL ?? process.env.ADMIN_DATABASE_URL,
    max: poolSizes().owner,
    idleTimeoutMillis: POOL_DEFAULTS.idleTimeoutMillis,
    statement_timeout: timeouts().owner,
    idle_in_transaction_session_timeout: timeouts().idleInTransaction,
  });
  return ownerPool;
}

/** App connection (role tableos_app, row-level security applies). Falls back to the owner URL in development. */
export function getAppPool(): pg.Pool {
  appPool ??= new pg.Pool({
    connectionString: process.env.APP_DATABASE_URL ?? process.env.DATABASE_URL,
    max: poolSizes().app,
    idleTimeoutMillis: POOL_DEFAULTS.idleTimeoutMillis,
    statement_timeout: timeouts().app,
    idle_in_transaction_session_timeout: timeouts().idleInTransaction,
  });
  return appPool;
}

export async function closePools() {
  await Promise.all([ownerPool?.end(), appPool?.end()]);
  ownerPool = appPool = undefined;
}

export interface ConnectionBudget {
  instances: number;
  perInstance: number;
  worstCase: number;
  maxConnections: number;
  /** Connections kept free for the migration job, backup verify and manual sessions. */
  reserved: number;
  ok: boolean;
  message: string;
}

/** Worst case of all instances' pools against the server's max_connections minus a reserve of 10. */
export function connectionBudget(maxConnections: number, env = process.env): ConnectionBudget {
  const instances = envInt('MAX_INSTANCES', 4, env);
  const { app, owner } = poolSizes(env);
  const perInstance = app + owner;
  const worstCase = instances * perInstance;
  const reserved = 10;
  const ok = worstCase <= maxConnections - reserved;
  return {
    instances,
    perInstance,
    worstCase,
    maxConnections,
    reserved,
    ok,
    message: ok
      ? `Database connections: up to ${worstCase} of ${maxConnections} (${instances} instances × ${perInstance}).`
      : `Database connections may run out: ${instances} instances × ${perInstance} = ${worstCase}, but the server allows ${maxConnections} and ${reserved} are kept for jobs. Lower DB_POOL_APP or DB_POOL_OWNER, or MAX_INSTANCES.`,
  };
}

/** Logs a warning at start-up when the pools could exceed max_connections. Never stops the server. */
export async function checkConnectionBudget(log: (m: string) => void = console.warn): Promise<ConnectionBudget | null> {
  try {
    const r = await getOwnerPool().query<{ max_connections: string }>('SHOW max_connections');
    const b = connectionBudget(Number(r.rows[0].max_connections));
    if (!b.ok) log(b.message);
    return b;
  } catch {
    return null;
  }
}

export type Queryable = Pick<pg.PoolClient, 'query'>;
