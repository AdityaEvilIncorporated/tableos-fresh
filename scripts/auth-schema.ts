/**
 * Print the SQL Better Auth needs for our auth config, against an EMPTY database.
 * Use it to write a new migration when the auth config or Better Auth version changes:
 *   EMPTY_DB=postgres://.../scratch npx tsx scripts/auth-schema.ts
 */
import { getMigrations } from 'better-auth/db/migration';
import pg from 'pg';
import { createAuth } from '../src/server/auth.ts';

const auth = createAuth({ pool: new pg.Pool({ connectionString: process.env.EMPTY_DB }) });
const { compileMigrations } = await getMigrations(auth.options);
console.log(await compileMigrations());
process.exit(0);
