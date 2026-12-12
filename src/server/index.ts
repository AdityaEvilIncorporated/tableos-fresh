import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getRequestListener } from '@hono/node-server';
import type { Hono } from 'hono';
import { createApp, type AppEnv, type CreateAppOptions } from '../api/app.ts';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

// Minimal valid 16x16 single-color teal ICO fallback so /favicon.ico never 404s.
const FALLBACK_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#0B6B5D"/><text x="16" y="23" text-anchor="middle" font-family="sans-serif" font-weight="700" font-size="18" fill="#FFFFFF">T</text></svg>`;

export function resolveWebDir(customWebDir?: string): string {
  if (customWebDir) {
    return path.resolve(customWebDir);
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(process.cwd(), 'dist/web'),
    path.resolve(here, '../web'),
    path.resolve(here, '../../dist/web'),
  ];
  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'index.html'))) {
      return dir;
    }
  }
  return candidates[0];
}

function readSpaIndexHtml(webDir: string): string {
  const builtIndex = path.join(webDir, 'index.html');
  if (existsSync(builtIndex)) {
    return readFileSync(builtIndex, 'utf8');
  }
  const devIndex = path.resolve(process.cwd(), 'index.html');
  if (existsSync(devIndex)) {
    return readFileSync(devIndex, 'utf8');
  }
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>TableOS</title></head><body><div id="root"></div></body></html>';
}

export function attachWebSpa(app: Hono<AppEnv>, customWebDir?: string): void {
  const webDir = resolveWebDir(customWebDir);

  app.get('/favicon.ico', () => {
    const icoPath = path.join(webDir, 'favicon.ico');
    if (existsSync(icoPath)) {
      const bytes = readFileSync(icoPath);
      return new Response(bytes, {
        status: 200,
        headers: {
          'content-type': 'image/x-icon',
          'cache-control': 'public, max-age=86400',
        },
      });
    }
    return new Response(FALLBACK_FAVICON_SVG, {
      status: 200,
      headers: {
        'content-type': 'image/svg+xml',
        'cache-control': 'public, max-age=86400',
      },
    });
  });

  app.get('*', async (c, next) => {
    const reqPath = c.req.path;
    if (reqPath === '/api' || reqPath.startsWith('/api/')) {
      await next();
      return;
    }

    // Serve static files from dist/web safely (prevent directory traversal)
    if (reqPath !== '/' && existsSync(webDir)) {
      const decoded = decodeURIComponent(reqPath).replace(/^\/+/, '');
      const candidate = path.resolve(webDir, decoded);
      if (candidate.startsWith(webDir + path.sep) && existsSync(candidate)) {
        const stats = statSync(candidate);
        if (stats.isFile()) {
          const ext = path.extname(candidate).toLowerCase();
          const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
          const bytes = readFileSync(candidate);
          const cacheControl = reqPath.startsWith('/assets/')
            ? 'public, max-age=31536000, immutable'
            : 'no-cache';
          return new Response(bytes, {
            status: 200,
            headers: {
              'content-type': contentType,
              'cache-control': cacheControl,
            },
          });
        }
      }
    }

    // SPA fallback for all non-API GET routes
    const html = readSpaIndexHtml(webDir);
    return c.html(html, 200);
  });
}

export interface StartServerOptions extends CreateAppOptions {
  port?: number;
  host?: string;
  webDir?: string;
}

export interface RunningServer {
  server: Server;
  app: Hono<AppEnv>;
  port: number;
  close(): Promise<void>;
}

export async function startServer(options: StartServerOptions = {}): Promise<RunningServer> {
  const app = createApp(options);
  attachWebSpa(app, options.webDir);

  const port = options.port ?? Number(process.env.PORT ?? 3000);
  const host = options.host ?? '::';

  const listener = getRequestListener(app.fetch);
  const server = createServer(listener);

  const listen = (h: string) =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      // On '::' the socket is dual-stack: it accepts IPv6 (localhost/::1) and IPv4 (127.0.0.1).
      server.listen({ port, host: h, ipv6Only: false }, () => {
        server.off('error', reject);
        resolve();
      });
    });

  try {
    await listen(host);
  } catch (err) {
    const code = (err as { code?: string }).code;
    // Hosts without IPv6 cannot bind '::'; fall back to every IPv4 address.
    if (host !== '::' || (code !== 'EAFNOSUPPORT' && code !== 'EADDRNOTAVAIL')) throw err;
    await listen('0.0.0.0');
  }

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;

  const close = () =>
    new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });

  return { server, app, port: actualPort, close };
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
}

if (isMainModule()) {
  startServer()
    .then(({ port, close }) => {
      console.log(`TableOS server listening on http://localhost:${port}`);
      const shutdown = () => {
        close()
          .then(() => process.exit(0))
          .catch(() => process.exit(1));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('Failed to start TableOS server:', err);
      process.exit(1);
    });
}
