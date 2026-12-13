import { Hono, type Context } from 'hono';
import { AppError } from '../../core/errors.ts';
import { getOwnerPool } from '../../db/pg.ts';
import { getAuth } from '../../server/auth.ts';
import { SUSPENDED_SIGN_IN, ownerRestaurantSuspended } from '../../services/restaurants.ts';
import { ADMIN_DISABLED, disabledAdminEmail } from '../../services/admin-accounts.ts';
import type { AppEnv } from '../app.ts';
import { TOO_MANY_CODES, clientIp, totpFailures } from '../middleware/security.ts';

export const WRONG_LOGIN = 'Email or password is not correct.';
export const WRONG_CODE = 'That code is not correct. Enter the current 6-digit code from your authenticator app.';

/** Sign-in failures per normalized email (never per IP): 10 in 15 minutes, then wait. */
const failures = new Map<string, number[]>();
const WINDOW_MS = 15 * 60_000;
const MAX_FAILURES = 10;

export const normalizeEmail = (e: unknown) => (typeof e === 'string' ? e.trim().toLowerCase() : '');

function recentFailures(email: string, now: number) {
  const list = (failures.get(email) ?? []).filter((t) => now - t < WINDOW_MS);
  failures.set(email, list);
  return list;
}

/** Shared with the Windows app's connect and restore, which also check the owner's password. */
export function assertSignInAllowed(email: string, now: number) {
  if (email && recentFailures(email, now).length >= MAX_FAILURES) {
    throw new AppError(429, 'too_many_attempts', 'Too many sign-in attempts. Wait 15 minutes, then try again.');
  }
}
export function noteSignInFailure(email: string, now: number) {
  if (email) recentFailures(email, now).push(now);
}

const toSnake = (s: string) => s.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '').toLowerCase() || 'auth_error';

/** Better Auth answers {code, message}; the API contract is {error:{code, message}}. */
async function reshape(res: Response, override?: { status?: number; code: string; message: string }): Promise<Response> {
  if (res.status < 400) return res;
  let code = 'auth_error';
  let message = 'Sign-in did not work. Try again.';
  try {
    const b = (await res.clone().json()) as { code?: string; message?: string };
    if (b.code) code = toSnake(b.code);
    if (b.message) message = b.message.endsWith('.') ? b.message : `${b.message}.`;
  } catch {
    /* not JSON */
  }
  if (override) ({ code, message } = override);
  const headers = new Headers(res.headers);
  headers.set('content-type', 'application/json');
  headers.delete('content-length');
  return new Response(JSON.stringify({ error: { code, message } }), { status: override?.status ?? res.status, headers });
}

async function forward(c: Context<AppEnv>, req: Request = c.req.raw) {
  return getAuth().handler(req);
}

export function authRoutes() {
  const r = new Hono<AppEnv>();

  // No public sign-up: owners join by invitation, admins via admin:create.
  r.all('/sign-up/*', () => {
    throw new AppError(403, 'signup_disabled', 'Sign-up is not available. Restaurant owners join by invitation from TableOS.');
  });

  r.post('/sign-in/email', async (c) => {
    const raw = c.req.raw.clone();
    const body = (await c.req.json().catch(() => ({}))) as { email?: unknown };
    const email = normalizeEmail(body.email);
    const now = c.get('clock').now().getTime();
    assertSignInAllowed(email, now);
    const res = await forward(c, raw);
    if (res.status === 401 || res.status === 400) {
      if (email) recentFailures(email, now).push(now);
      return reshape(res, { status: 401, code: 'invalid_login', message: WRONG_LOGIN });
    }
    if (res.ok && email) failures.delete(email);
    if (res.ok && email && (await disabledAdminEmail(getOwnerPool(), email))) {
      // A turned-off admin: the password was right, but no session or 2-step cookie is handed out.
      const data = (await res.clone().json().catch(() => null)) as { token?: string } | null;
      if (data?.token) await getOwnerPool().query(`DELETE FROM session WHERE token = $1`, [data.token]);
      throw new AppError(403, 'admin_disabled', ADMIN_DISABLED);
    }
    if (res.ok) {
      // Suspended restaurants: the password was right, but no new owner session is kept.
      const data = (await res.clone().json().catch(() => null)) as { token?: string; user?: { id?: string; role?: string } } | null;
      if (data?.user?.id && data.user.role === 'owner' && (await ownerRestaurantSuspended(getOwnerPool(), data.user.id))) {
        if (data.token) await getOwnerPool().query(`DELETE FROM session WHERE token = $1`, [data.token]);
        throw new AppError(409, 'restaurant_suspended', SUSPENDED_SIGN_IN);
      }
    }
    return reshape(res);
  });

  r.post('/two-factor/verify-totp', async (c) => {
    // Wrong authenticator codes are limited per address, so a known password does not open a code-guessing loop.
    const ip = clientIp(c);
    if (totpFailures.blocked(ip)) throw new AppError(429, 'too_many_attempts', TOO_MANY_CODES);
    const res = await forward(c);
    if (res.status >= 400 && res.status < 500) {
      totpFailures.hit(ip);
      return reshape(res, { status: 401, code: 'invalid_code', message: WRONG_CODE });
    }
    return reshape(res);
  });

  r.on(['GET', 'POST'], '/*', async (c) => reshape(await forward(c)));
  return r;
}

/** Test helper: forget sign-in failures. */
export const resetSignInLimits = () => failures.clear();
