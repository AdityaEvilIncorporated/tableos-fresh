import type { Hono } from 'hono';
import { createClock, type Clock } from '../core/clock.ts';
import type { AppEnv } from '../api/app.ts';
import { startServer } from '../server/index.ts';

export interface TestServerOptions {
  now?: Date | string | number;
  clock?: Clock;
  port?: number;
  host?: string;
  mode?: 'cloud' | 'hub';
  webDir?: string;
}

export interface TestServer {
  url: string;
  port: number;
  clock: Clock;
  app: Hono<AppEnv>;
  close(): Promise<void>;
}

export async function startTestServer(options: TestServerOptions = {}): Promise<TestServer> {
  const clock = options.clock ?? createClock(options.now);
  const running = await startServer({
    port: options.port ?? 0,
    host: options.host ?? '127.0.0.1',
    clock,
    mode: options.mode ?? 'cloud',
    enableTestClock: true,
    webDir: options.webDir,
  });

  return {
    url: `http://127.0.0.1:${running.port}`,
    port: running.port,
    clock,
    app: running.app,
    close: running.close,
  };
}

export interface ClientResponse<T = any> {
  status: number;
  ok: boolean;
  headers: Headers;
  text: string;
  body: T;
}

export interface RequestOptions {
  body?: unknown;
  headers?: Record<string, string>;
}

export interface TestClient {
  readonly baseUrl: string;
  readonly cookies: Map<string, string>;
  request<T = any>(
    method: string,
    path: string,
    options?: RequestOptions,
  ): Promise<ClientResponse<T>>;
  get<T = any>(path: string, headers?: Record<string, string>): Promise<ClientResponse<T>>;
  post<T = any>(
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<ClientResponse<T>>;
  put<T = any>(
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<ClientResponse<T>>;
  patch<T = any>(
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<ClientResponse<T>>;
  delete<T = any>(
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<ClientResponse<T>>;
}

function storeCookies(headers: Headers, jar: Map<string, string>): void {
  const getSetCookie = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  const setCookies = typeof getSetCookie === 'function'
    ? getSetCookie.call(headers)
    : headers.get('set-cookie')
      ? [headers.get('set-cookie')!]
      : [];

  for (const raw of setCookies) {
    const firstPart = raw.split(';')[0]?.trim();
    if (!firstPart) continue;
    const eq = firstPart.indexOf('=');
    if (eq === -1) continue;
    const name = firstPart.slice(0, eq).trim();
    const value = firstPart.slice(eq + 1).trim();
    if (value === '') {
      jar.delete(name);
    } else {
      jar.set(name, value);
    }
  }
}

export function createClient(baseUrl: string): TestClient {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const cookies = new Map<string, string>();

  async function request<T = any>(
    method: string,
    reqPath: string,
    options: RequestOptions = {},
  ): Promise<ClientResponse<T>> {
    const url = reqPath.startsWith('http://') || reqPath.startsWith('https://')
      ? reqPath
      : `${normalizedBase}${reqPath.startsWith('/') ? '' : '/'}${reqPath}`;

    const headers = new Headers(options.headers);
    if (cookies.size > 0 && !headers.has('cookie')) {
      const cookieHeader = Array.from(cookies.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
      headers.set('cookie', cookieHeader);
    }

    let payload: string | undefined;
    if (options.body !== undefined) {
      if (typeof options.body === 'string') {
        payload = options.body;
      } else {
        payload = JSON.stringify(options.body);
        if (!headers.has('content-type')) {
          headers.set('content-type', 'application/json');
        }
      }
    }

    const res = await fetch(url, {
      method,
      headers,
      body: payload,
      redirect: 'manual',
    });

    storeCookies(res.headers, cookies);

    const text = await res.text();
    let body: any = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }

    return {
      status: res.status,
      ok: res.ok,
      headers: res.headers,
      text,
      body: body as T,
    };
  }

  return {
    baseUrl: normalizedBase,
    cookies,
    request,
    get: (p, headers) => request('GET', p, { headers }),
    post: (p, body, headers) => request('POST', p, { body, headers }),
    put: (p, body, headers) => request('PUT', p, { body, headers }),
    patch: (p, body, headers) => request('PATCH', p, { body, headers }),
    delete: (p, body, headers) => request('DELETE', p, { body, headers }),
  };
}
