import { betterAuth } from 'better-auth';
import { twoFactor } from 'better-auth/plugins';
import pg from 'pg';

/**
 * Better Auth for online logins (admin with TOTP, restaurant owners).
 * Sign-up is disabled: admins are created by the seed or admin:create, owners by invitation.
 */
export function createAuth(opts: { databaseUrl?: string; secret?: string; baseURL?: string } = {}) {
  const baseURL = opts.baseURL ?? process.env.BETTER_AUTH_URL ?? `http://localhost:${process.env.PORT ?? 3000}`;
  const port = new URL(baseURL).port;
  return betterAuth({
    appName: 'TableOS',
    baseURL,
    basePath: '/api/auth',
    secret: opts.secret ?? authSecret(),
    database: new pg.Pool({ connectionString: opts.databaseUrl ?? process.env.DATABASE_URL }),
    emailAndPassword: { enabled: true, disableSignUp: true, minPasswordLength: 8 },
    user: { additionalFields: { role: { type: 'string', required: true, defaultValue: 'owner', input: false } } },
    trustedOrigins: [`http://localhost:${port}`, `http://127.0.0.1:${port}`],
    advanced: { useSecureCookies: baseURL.startsWith('https://') },
    plugins: [twoFactor({ issuer: 'TableOS' })],
  });
}

export function authSecret(): string {
  const s = process.env.BETTER_AUTH_SECRET;
  if (s) return s;
  if (process.env.NODE_ENV === 'production') throw new Error('Set BETTER_AUTH_SECRET (64 hex characters) before starting in production.');
  return 'dev-only-secret-not-for-production-use-0000000000';
}
