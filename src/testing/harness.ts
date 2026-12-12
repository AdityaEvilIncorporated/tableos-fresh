import { createClock, type Clock } from '../core/clock.ts';
import { startServer } from '../server/index.ts';

export interface TestServer {
  url: string;
  clock: Clock;
  app: Awaited<ReturnType<typeof startServer>>['app'];
  close(): Promise<void>;
}

/** Start the full server on a random port with a controllable clock. */
export async function startTestServer(opts: { now?: string; webDir?: string } = {}): Promise<TestServer> {
  const clock = createClock(opts.now);
  const s = await startServer({ port: 0, host: '127.0.0.1', clock, testClock: true, webDir: opts.webDir });
  return { url: `http://127.0.0.1:${s.port}`, clock, app: s.app, close: s.close };
}

export interface Res<T = any> {
  status: number;
  headers: Headers;
  text: string;
  body: T;
}

/** A fetch client that keeps cookies, like a browser tab. */
export function createClient(baseUrl: string) {
  const jar = new Map<string, string>();
  async function request<T = any>(method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res<T>> {
    const h: Record<string, string> = { ...headers };
    if (jar.size) h.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    if (body !== undefined && typeof body !== 'string') h['content-type'] ??= 'application/json';
    const r = await fetch(baseUrl + p, { method, headers: h, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    for (const c of r.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
    const text = await r.text();
    let parsed: any = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: r.status, headers: r.headers, text, body: parsed };
  }
  return {
    baseUrl,
    cookies: jar,
    request,
    get: <T = any>(p: string, h?: Record<string, string>) => request<T>('GET', p, undefined, h),
    post: <T = any>(p: string, b?: unknown, h?: Record<string, string>) => request<T>('POST', p, b ?? {}, h),
    put: <T = any>(p: string, b?: unknown) => request<T>('PUT', p, b ?? {}),
    patch: <T = any>(p: string, b?: unknown) => request<T>('PATCH', p, b ?? {}),
    del: <T = any>(p: string) => request<T>('DELETE', p),
  };
}
export type TestClient = ReturnType<typeof createClient>;
