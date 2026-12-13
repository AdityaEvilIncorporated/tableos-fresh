import { createHash } from 'node:crypto';
import type { MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import { AppError, badRequest } from '../../core/errors.ts';
import { asAdmin } from '../../db/tenant.ts';
import type { AppEnv } from '../app.ts';
import { TERMINAL_COOKIE } from './pos.ts';

export const KEY_HEADER = 'idempotency-key';
export const REPLAYED_HEADER = 'idempotent-replayed';
export const IN_PROGRESS = 'This change is still being saved. Wait a moment, then check the screen again.';
const KEY = /^[A-Za-z0-9_-]{16,64}$/;
const KEEP_HOURS = 24;
const MAX_BODY = 256 * 1024;

/** Sign-in, pairing, hub and sync calls set cookies or are idempotent already; they are never replayed. */
const SKIP = /^\/api\/(auth|pos\/(switch-user|switch-outlet|sign-out-user|terminals|heartbeat)|invites|admin-setup|hub|sync|pair|test)\b/;

/**
 * Safe retries for tills and phones on a weak connection. A change sent again with the same
 * Idempotency-Key gets the first answer back instead of being applied twice. Keys are scoped to the
 * till (its cookie), the method and the path, and kept for 24 hours. Server errors are not kept,
 * so they can be retried.
 */
export const idempotency: MiddlewareHandler<AppEnv> = async (c, next) => {
  const key = c.req.header(KEY_HEADER);
  if (!key || c.req.method === 'GET' || c.req.method === 'HEAD' || SKIP.test(c.req.path)) return next();
  if (!KEY.test(key)) throw badRequest('The Idempotency-Key header must be 16 to 64 letters, digits, dashes or underscores. Send a new key and try again.', 'invalid_idempotency_key');
  const scope = getCookie(c, TERMINAL_COOKIE) ?? c.req.header('x-tableos-local-key') ?? 'public';
  const id = createHash('sha256').update(`${scope}\n${c.req.method}\n${c.req.path}\n${key}`).digest('hex');
  const now = c.get('clock').now();

  const prior = await asAdmin(async (db) => {
    if (Math.random() < 0.02) {
      await db.query(`DELETE FROM idempotency_keys WHERE created_at < $1`, [new Date(Date.now() - KEEP_HOURS * 3600_000).toISOString()]);
    }
    const claimed = await db.query(`INSERT INTO idempotency_keys(id, created_at) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING RETURNING id`, [id, now.toISOString()]);
    if (claimed.rowCount) return null;
    return (await db.query(`SELECT status, content_type, body FROM idempotency_keys WHERE id = $1`, [id])).rows[0] ?? null;
  });
  if (prior) {
    if (prior.status == null) throw new AppError(409, 'request_in_progress', IN_PROGRESS);
    return c.body(prior.body ?? '', prior.status, { 'content-type': prior.content_type ?? 'application/json', [REPLAYED_HEADER]: 'true' });
  }

  let stored = false;
  try {
    await next();
    const res = c.res;
    if (res.status < 500 && !res.headers.get('set-cookie')) {
      const text = await res.clone().text();
      if (text.length <= MAX_BODY) {
        await asAdmin((db) =>
          db.query(`UPDATE idempotency_keys SET status = $2, content_type = $3, body = $4 WHERE id = $1`, [
            id, res.status, res.headers.get('content-type') ?? 'application/json', text,
          ]),
        );
        stored = true;
      }
    }
  } finally {
    if (!stored) await asAdmin((db) => db.query(`DELETE FROM idempotency_keys WHERE id = $1`, [id])).catch(() => undefined);
  }
};
