import { Hono } from 'hono';
import { createClock, type Clock } from '../core/clock.ts';
import { AppError, badRequest, isAppError } from '../core/errors.ts';
import { auditTrail } from './middleware/audit.ts';
import { idempotency } from './middleware/idempotency.ts';
import {
  PUBLIC_ORDERS_LIMIT, PUBLIC_READS_LIMIT, clientIp, publicLimits, rateLimit, securityHeaders, sizeLimits,
} from './middleware/security.ts';
import type { PosContext } from './middleware/pos.ts';
import { activityRoutes } from './routes/activity.ts';
import { adminRoutes } from './routes/admin.ts';
import { ownerDataRoutes } from './routes/database.ts';
import { setupRoutes } from './routes/setup.ts';
import { authRoutes } from './routes/auth.ts';
import { billRoutes } from './routes/bills.ts';
import { menuRoutes } from './routes/menu.ts';
import { orderRoutes } from './routes/orders.ts';
import { kdsRoutes } from './routes/kds.ts';
import { qrRoutes } from './routes/qr.ts';
import { printRoutes } from './routes/printing.ts';
import { shiftRoutes } from './routes/shifts.ts';
import { hubCloudRoutes } from './routes/hub.ts';
import { onboardingRoutes } from './routes/onboarding.ts';
import { ownerRoutes } from './routes/owner.ts';
import { posRoutes } from './routes/pos.ts';
import { publicRoutes } from './routes/public.ts';
import { staffRoutes } from './routes/staff.ts';
import { tableRoutes } from './routes/tables.ts';

export const APP_VERSION = '0.1.0';

export type AppEnv = { Variables: { clock: Clock; pos?: PosContext } };

export interface AppOptions {
  clock?: Clock;
  /** Honour the X-TableOS-Now header and /api/test/clock. Never on in production. */
  testClock?: boolean;
  /** 'hub' serves the outlet's Windows app over SQLite: no owner sign-in, control center or public QR routes. */
  mode?: 'cloud' | 'hub';
  /** Extra routes mounted at /api (the hub's pairing and status endpoints). */
  extraRoutes?: Hono<AppEnv>;
  /** Per-address limits on the public QR routes. Off under NODE_ENV=test, where every test shares one address. */
  rateLimits?: boolean;
}

export function createApp(opts: AppOptions = {}) {
  const clock = opts.clock ?? createClock();
  const testClock = opts.testClock ?? process.env.NODE_ENV !== 'production';
  const app = new Hono<AppEnv>();
  const limits = opts.rateLimits ?? process.env.NODE_ENV !== 'test';

  app.onError((err, c) => {
    if (isAppError(err)) return c.json(err.toJSON(), err.status as 400);
    if (err instanceof SyntaxError) {
      return c.json(badRequest('The request body is not valid JSON. Fix it and send again.', 'invalid_json').toJSON(), 400);
    }
    console.error(err);
    return c.json({ error: { code: 'internal_error', message: 'Something went wrong on the server. Try again in a moment.' } }, 500);
  });

  app.use('*', securityHeaders);
  app.use('/api/*', sizeLimits());

  app.use('*', async (c, next) => {
    const at = testClock ? c.req.header('x-tableos-now') : undefined;
    if (at) {
      try {
        c.set('clock', createClock(at));
      } catch {
        throw badRequest('The X-TableOS-Now header is not a valid ISO time. Send a time like 2026-12-12T10:00:00Z.', 'invalid_clock');
      }
    } else {
      c.set('clock', clock);
    }
    await next();
  });

  app.get('/health', (c) => c.text('ok'));
  app.get('/api/version', (c) => c.json({ version: APP_VERSION }));

  // Retries with the same Idempotency-Key are answered from the first try; then the activity log.
  app.use('/api/*', idempotency);
  app.use('/api/*', auditTrail);

  const cloud = (opts.mode ?? 'cloud') === 'cloud';
  if (opts.extraRoutes) app.route('/api', opts.extraRoutes);
  if (cloud) app.route('/api/auth', authRoutes());
  app.route('/api', posRoutes());
  if (cloud) app.route('/api', onboardingRoutes());
  app.route('/api/staff', staffRoutes());
  if (cloud) app.route('/api', adminRoutes());
  app.route('/api', ownerRoutes());
  if (cloud) app.route('/api', ownerDataRoutes());
  if (cloud) app.route('/api', setupRoutes());
  if (cloud) app.route('/api', hubCloudRoutes());
  app.route('/api', menuRoutes());
  app.route('/api', tableRoutes());
  app.route('/api', orderRoutes());
  app.route('/api', kdsRoutes());
  app.route('/api', billRoutes());
  app.route('/api', qrRoutes());
  app.route('/api', printRoutes());
  app.route('/api', shiftRoutes());
  app.route('/api', activityRoutes());
  if (cloud) {
    // QR customers need no login, so their routes are limited per phone address.
    const enabled = () => limits;
    app.post('/api/public/*', rateLimit({ limiter: publicLimits.orders, key: (c) => clientIp(c), message: PUBLIC_ORDERS_LIMIT, enabled }));
    app.get('/api/public/*', rateLimit({ limiter: publicLimits.reads, key: (c) => clientIp(c), message: PUBLIC_READS_LIMIT, enabled }));
    app.route('/api/public', publicRoutes());
  }

  if (testClock) {
    app.post('/api/test/clock', async (c) => {
      const body = (await c.req.json()) as { now?: string | null };
      if (body.now == null) clock.reset();
      else {
        try {
          clock.set(body.now);
        } catch {
          throw new AppError(422, 'invalid_fields', 'The time is not valid. Send an ISO time or null.', { now: 'Use an ISO time such as 2026-12-12T10:00:00Z.' });
        }
      }
      return c.json({ now: clock.iso() });
    });
  }

  app.notFound((c) =>
    c.req.path.startsWith('/api/') || c.req.path === '/api'
      ? c.json({ error: { code: 'not_found', message: `There is no API endpoint ${c.req.method} ${c.req.path}. Check the address and try again.` } }, 404)
      : c.text('Not found', 404),
  );

  return app;
}
