import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getConnInfo } from '@hono/node-server/conninfo';
import { AppError } from '../../core/errors.ts';
import { Limiter, approverFailures } from '../../core/limiter.ts';

export { Limiter };

/**
 * Content Security Policy for every page: scripts, styles, fonts and calls only from this server,
 * no framing (clickjacking), no plugins. Inline style attributes are allowed because React sets them.
 */
export const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** Security headers on every answer (pages and API). HSTS only where the server is reached over HTTPS. */
export const securityHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  const h = c.res.headers;
  h.set('x-content-type-options', 'nosniff');
  h.set('x-frame-options', 'DENY');
  h.set('referrer-policy', 'same-origin');
  h.set('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  h.set('cross-origin-opener-policy', 'same-origin');
  if (!h.has('content-security-policy')) h.set('content-security-policy', CSP);
  if ((process.env.BETTER_AUTH_URL ?? '').startsWith('https://')) h.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
  // API answers can carry bills and staff names: never keep them in shared caches.
  if (c.req.path.startsWith('/api/') && !h.has('cache-control')) h.set('cache-control', 'no-store');
};

export const TOO_LARGE = (mb: number) => `The request is too large (over ${mb} MB). Send less data at once, then try again.`;

/** Request size limits: 2 MB for normal calls (the menu CSV limit of 1 MB fits), 25 MB for hub sync and connect, restaurant data imports and menu photos. */
export function sizeLimits(): MiddlewareHandler {
  const small = bodyLimit({ maxSize: 2 * 1024 * 1024, onError: () => { throw new AppError(413, 'too_large', TOO_LARGE(2)); } });
  const large = bodyLimit({ maxSize: 25 * 1024 * 1024, onError: () => { throw new AppError(413, 'too_large', TOO_LARGE(25)); } });
  return async (c, next) => {
    if (c.req.method === 'GET' || c.req.method === 'HEAD') return next();
    return /^\/api\/(sync|hub)\//.test(c.req.path) || c.req.path === '/api/admin/imports' || c.req.path === '/api/menu/import/photo'
      ? large(c, next)
      : small(c, next);
  };
}

/**
 * The caller's address. On Cloud Run (production) Google's front end appends the real client address as the
 * last X-Forwarded-For entry; anything before it was sent by the client and is ignored. Elsewhere (local
 * development, the outlet's Windows app on the restaurant Wi-Fi) the socket address is used, so a phone
 * cannot pick its own address by sending the header.
 */
export function clientIp(c: Context, opts: { trustProxy?: boolean } = {}): string {
  if (opts.trustProxy ?? process.env.NODE_ENV === 'production') {
    const xff = c.req.header('x-forwarded-for');
    const last = xff?.split(',').map((s) => s.trim()).filter(Boolean).pop();
    if (last) return last;
  }
  try {
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Every request counts; over the limit the caller gets 429 with the wait time. */
export function rateLimit(opts: { limiter: Limiter; key: (c: Context) => string; message: string; enabled?: () => boolean }): MiddlewareHandler {
  return async (c, next) => {
    if (opts.enabled && !opts.enabled()) return next();
    const key = opts.key(c);
    if (opts.limiter.blocked(key)) {
      c.header('retry-after', String(Math.ceil(opts.limiter.windowMs / 1000)));
      throw new AppError(429, 'too_many_requests', opts.message);
    }
    opts.limiter.hit(key);
    await next();
  };
}

/** Limits for the public QR pages, per customer address. Tests on one machine switch them off with NODE_ENV=test. */
export const publicLimits = {
  orders: new Limiter(20, 10 * 60_000),
  reads: new Limiter(300, 60_000),
};
export const PUBLIC_ORDERS_LIMIT = 'Too many orders from this phone. Wait 10 minutes or ask the staff.';
export const PUBLIC_READS_LIMIT = 'Too many requests from this phone. Wait a minute, then reload the page.';

/** Wrong admin authenticator codes per address: 10 in 15 minutes, then wait. */
export const totpFailures = new Limiter(10, 15 * 60_000);
export const TOO_MANY_CODES = 'Too many wrong codes. Wait 15 minutes, then try again.';


export function resetSecurityLimits() {
  publicLimits.orders.clear();
  publicLimits.reads.clear();
  totpFailures.clear();
  approverFailures.clear();
}
