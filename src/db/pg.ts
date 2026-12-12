import pg from 'pg';
import { hubContext } from './context.ts';

// bigint (int8) columns hold paise; sums stay far below 2^53, so return numbers.
pg.types.setTypeParser(20, (v) => Number(v));

let ownerPool: pg.Pool | undefined;
let appPool: pg.Pool | undefined;

/** Owner connection: migrations, seed, admin work and global lookups. */
export function getOwnerPool(): pg.Pool {
  // On the outlet hub every lookup goes to its SQLite database.
  const hub = hubContext();
  if (hub) return hub.store as unknown as pg.Pool;
  ownerPool ??= new pg.Pool({ connectionString: process.env.DATABASE_URL ?? process.env.ADMIN_DATABASE_URL, max: 5 });
  return ownerPool;
}

/** App connection (role tableos_app, row-level security applies). Falls back to the owner URL in development. */
export function getAppPool(): pg.Pool {
  appPool ??= new pg.Pool({ connectionString: process.env.APP_DATABASE_URL ?? process.env.DATABASE_URL, max: 10 });
  return appPool;
}

export async function closePools() {
  await Promise.all([ownerPool?.end(), appPool?.end()]);
  ownerPool = appPool = undefined;
}

export type Queryable = Pick<pg.PoolClient, 'query'>;
