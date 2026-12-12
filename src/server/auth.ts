import { betterAuth } from 'better-auth';
import { twoFactor } from 'better-auth/plugins';
import type pg from 'pg';
import { getOwnerPool } from '../db/pg.ts';

/**
 * Better Auth for online logins (admin with TOTP, restaurant owners).
 * Sign-up is disabled: admins come from the seed or admin:create, owners from invitations.
 */
export function createAuth(opts: { pool?: pg.Pool; secret?: string; baseURL?: string } = {}) {
  const baseURL = opts.baseURL ?? process.env.BETTER_AUTH_URL ?? `http://localhost:${process.env.PORT ?? 3000}`;
  const port = new URL(baseURL).port;
  const origins = new Set([new URL(baseURL).origin]);
  if (port) for (const h of ['localhost', '127.0.0.1']) origins.add(`http://${h}:${port}`);
  return betterAuth({
    appName: 'TableOS',
    baseURL,
    basePath: '/api/auth',
    secret: opts.secret ?? authSecret(),
    database: opts.pool ?? getOwnerPool(),
    emailAndPassword: { enabled: true, disableSignUp: true, minPasswordLength: 10 },
    user: { additionalFields: { role: { type: 'string', required: true, defaultValue: 'owner', input: false } } },
    session: { expiresIn: 60 * 60 * 24 * 7, updateAge: 60 * 60 * 24 },
    trustedOrigins: [...origins],
    // Our own limiter keys sign-in attempts by email (every test comes from one IP).
    rateLimit: { enabled: false },
    advanced: { useSecureCookies: baseURL.startsWith('https://') },
    plugins: [twoFactor({ issuer: 'TableOS' })],
  });
}

export type Auth = ReturnType<typeof createAuth>;

let shared: Auth | undefined;
export const getAuth = () => (shared ??= createAuth());

export function authSecret(): string {
  const s = process.env.BETTER_AUTH_SECRET;
  if (s) return s;
  if (process.env.NODE_ENV === 'production') throw new Error('Set BETTER_AUTH_SECRET (64 hex characters) before starting in production.');
  return 'dev-only-secret-not-for-production-use-0000000000';
}
