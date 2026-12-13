import { createServer, type Server } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRequestListener } from '@hono/node-server';
import { createApp, type AppOptions } from '../api/app.ts';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

const here = path.dirname(fileURLToPath(import.meta.url));
/** dist/server/index.js -> dist/web; src/server/index.ts -> dist/web. */
export const defaultWebDir = [path.resolve(here, '../web'), path.resolve(here, '../../dist/web')].find((d) =>
  existsSync(path.join(d, 'index.html')),
) ?? path.resolve(here, '../../dist/web');

const FALLBACK_HTML = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>TableOS</title></head><body><div id="root"></div></body></html>';

export function buildApp(opts: AppOptions & { webDir?: string } = {}) {
  const app = createApp(opts);
  const webDir = opts.webDir ?? defaultWebDir;
  const indexPath = path.join(webDir, 'index.html');

  app.get('*', async (c, next) => {
    if (c.req.path === '/api' || c.req.path.startsWith('/api/')) return next();
    const rel = decodeURIComponent(c.req.path).replace(/^\/+/, '');
    const file = path.resolve(webDir, rel);
    if (rel && file.startsWith(webDir + path.sep) && existsSync(file) && statSync(file).isFile()) {
      const type = TYPES[path.extname(file)] ?? 'application/octet-stream';
      const cache = rel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
      return c.body(readFileSync(file), 200, { 'content-type': type, 'cache-control': cache });
    }
    if (rel === 'favicon.ico') return c.body(null, 204);
    // Every other path is a screen of the single-page app.
    const html = existsSync(indexPath) ? readFileSync(indexPath, 'utf8') : FALLBACK_HTML;
    return c.html(html);
  });
  return app;
}

export interface Running {
  server: Server;
  port: number;
  close(): Promise<void>;
}

/** Listen on '::' (dual stack, so both localhost and 127.0.0.1 answer); fall back to IPv4 when IPv6 is off. */
export async function listen(handler: Parameters<typeof createServer>[1], port: number, host?: string): Promise<Running> {
  const server = createServer(handler);
  const tryListen = (h: string) =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ port, host: h, ipv6Only: false }, () => {
        server.off('error', reject);
        resolve();
      });
    });
  if (host) await tryListen(host);
  else {
    try {
      await tryListen('::');
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'EAFNOSUPPORT' && code !== 'EADDRNOTAVAIL') throw e;
      await tryListen('0.0.0.0');
    }
  }
  const addr = server.address();
  return {
    server,
    port: typeof addr === 'object' && addr ? addr.port : port,
    close: () => new Promise((res, rej) => server.close((e) => (e ? rej(e) : res()))),
  };
}

export async function startServer(opts: AppOptions & { port?: number; host?: string; webDir?: string } = {}) {
  const app = buildApp(opts);
  const running = await listen(getRequestListener(app.fetch), opts.port ?? Number(process.env.PORT ?? 3000), opts.host);
  return { ...running, app };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { migrate } = await import('../db/migrate.ts');
  // Refuse to start in production without the key that signs the Windows apps' feature snapshots.
  (await import('../core/feature-signing.ts')).signingKey();
  if (process.env.DATABASE_URL) await migrate();
  const { port, close } = await startServer();
  const { startOutbox } = await import('./mailer.ts');
  startOutbox();
  // Daily usage snapshot per restaurant with a plan (runs hourly; one row per IST day). On in production; elsewhere only
  // with USAGE_METER=on, so a test server's data does not change on its own while tests compare row counts.
  if (process.env.NODE_ENV === 'production' || process.env.USAGE_METER === 'on') {
    const { recordUsage } = await import('../services/plans.ts');
    const { getOwnerPool } = await import('../db/pg.ts');
    const meter = () => void recordUsage(getOwnerPool(), new Date()).catch((e) => console.error('usage meter', e));
    setTimeout(meter, 30_000).unref();
    setInterval(meter, 3600_000).unref();
  }
  // Onboarding stuck alerts (24 hours without a stage change): same switch as the usage meter.
  if (process.env.NODE_ENV === 'production' || process.env.ONBOARDING_ALERTS === 'on') {
    const { alertStuck } = await import('../services/onboarding-board.ts');
    const { emailConfigured } = await import('../services/restaurants.ts');
    const { asAdmin } = await import('../db/tenant.ts');
    const { kickOutbox } = await import('./mailer.ts');
    const check = () =>
      void asAdmin((db) => alertStuck(db, new Date(), emailConfigured()))
        .then((r) => r.emailed && kickOutbox())
        .catch((e) => console.error('stuck alerts', e));
    setTimeout(check, 60_000).unref();
    setInterval(check, 3600_000).unref();
  }
  const { checkConnectionBudget } = await import('../db/pg.ts');
  void checkConnectionBudget();
  console.log(`TableOS listening on http://localhost:${port}`);
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void close().finally(() => process.exit(0)));
}
