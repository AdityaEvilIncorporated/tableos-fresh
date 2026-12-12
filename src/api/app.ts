import { Hono } from 'hono';
import { createClock, type Clock } from '../core/clock.ts';
import { AppError, badRequest, notFound } from '../core/errors.ts';
import { errorHandler } from './middleware/errors.ts';

export const APP_VERSION = '0.1.0';

export interface AppVariables {
  clock: Clock;
  mode: 'cloud' | 'hub';
}

export interface AppEnv {
  Variables: AppVariables;
}

export interface CreateAppOptions {
  clock?: Clock;
  mode?: 'cloud' | 'hub';
  version?: string;
  enableTestClock?: boolean;
}

export function createApp(options: CreateAppOptions = {}): Hono<AppEnv> {
  const baseClock = options.clock ?? createClock();
  const mode = options.mode ?? 'cloud';
  const version = options.version ?? APP_VERSION;
  const enableTestClock = options.enableTestClock ?? process.env.NODE_ENV !== 'production';

  const app = new Hono<AppEnv>();

  app.onError(errorHandler);

  app.use('*', async (c, next) => {
    let requestClock = baseClock;
    if (enableTestClock) {
      const overrideNow = c.req.header('x-tableos-now');
      if (overrideNow) {
        try {
          requestClock = createClock(overrideNow);
        } catch {
          throw badRequest(
            'Invalid X-TableOS-Now header value. Provide a valid ISO-8601 timestamp.',
            'invalid_clock_header',
          );
        }
      }
    }
    c.set('clock', requestClock);
    c.set('mode', mode);
    await next();
  });

  app.get('/health', (c) => c.text('ok', 200));

  app.get('/api/version', (c) => c.json({ version }, 200));

  if (enableTestClock) {
    app.post('/api/test/clock', async (c) => {
      let body: { now?: string | null };
      try {
        body = await c.req.json();
      } catch {
        throw badRequest(
          'The request body is not valid JSON. Send {"now": "<ISO timestamp>"} or {"now": null}.',
          'invalid_json',
        );
      }

      if (body.now === null || body.now === undefined) {
        baseClock.reset();
      } else {
        try {
          baseClock.set(body.now);
        } catch {
          throw new AppError(
            422,
            'invalid_timestamp',
            'Provide a valid ISO-8601 timestamp or null to reset the clock.',
            { now: 'Must be a valid ISO-8601 timestamp or null.' },
          );
        }
      }
      return c.json({ now: baseClock.iso() }, 200);
    });
  }

  // 404 JSON fallback for unknown /api or /api/* routes (works even when routes are added later)
  app.notFound((c) => {
    if (c.req.path === '/api' || c.req.path.startsWith('/api/')) {
      return c.json(
        notFound(
          'The requested API endpoint was not found. Check the URL and try again.',
          'not_found',
        ).toJSON(),
        404,
      );
    }
    return c.text('Not Found', 404);
  });

  return app;
}
