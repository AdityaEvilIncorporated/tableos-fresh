/** Fetch wrapper for the TableOS API. Errors carry the server's message (never a bare code). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fields: Record<string, string> = {},
    readonly errors: string[] = [],
  ) {
    super(message);
  }
}

/** The text to show for a failed call: the server's message, or the fallback with what to do next. */
export function errorText(e: unknown, fallback: string): string {
  if (e instanceof ApiError) return e.message;
  return /try again|check|ask|wait/i.test(fallback) ? fallback : `${fallback} Try again in a moment.`;
}

/** A random key per change, so a retry after a dropped connection is not applied twice (works on plain http too). */
export function newRequestKey(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/** Waits between retries of a change whose answer was lost (tests shorten them). */
export const RETRY_DELAYS_MS = [800, 2000];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function api<T = any>(method: string, path: string, body?: unknown, contentType = 'application/json'): Promise<T> {
  const change = method !== 'GET' && method !== 'HEAD';
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = contentType;
  if (change) headers['idempotency-key'] = newRequestKey();
  let res: Response | undefined;
  // A change is sent again with the same key when the connection drops or the first try is still saving;
  // the server answers a repeat from the first try, so nothing is saved twice.
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(path, {
        method,
        credentials: 'same-origin',
        headers: Object.keys(headers).length ? headers : undefined,
        body: body === undefined ? undefined : typeof body === 'string' || body instanceof Blob ? body : JSON.stringify(body),
      });
    } catch {
      res = undefined;
    }
    const retry = !res || (change && res.status === 409 && res.headers.get('content-type')?.includes('json') && (await res.clone().json().catch(() => null))?.error?.code === 'request_in_progress');
    if (!retry || attempt >= (change ? RETRY_DELAYS_MS.length : 0)) break;
    await sleep(RETRY_DELAYS_MS[attempt]);
  }
  if (!res) throw new ApiError(0, 'offline', 'Could not reach TableOS. Check the internet connection, then try again.');
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* not JSON */
  }
  if (!res.ok) {
    const e = data?.error;
    throw new ApiError(res.status, e?.code ?? 'error', e?.message ?? `The server answered ${res.status}. Try again in a moment.`, e?.fields ?? {}, e?.errors ?? []);
  }
  return data as T;
}

export const get = <T = any>(p: string) => api<T>('GET', p);
export const post = <T = any>(p: string, b: unknown = {}) => api<T>('POST', p, b);
export const patch = <T = any>(p: string, b: unknown = {}) => api<T>('PATCH', p, b);
export const put = <T = any>(p: string, b: unknown = {}) => api<T>('PUT', p, b);
export const del = <T = any>(p: string) => api<T>('DELETE', p);
export const postCsv = <T = any>(p: string, text: string) => api<T>('POST', p, text, 'text/csv');
/** Send a file as it is (an Excel file, a menu photo). */
export const postFile = <T = any>(p: string, file: Blob, type = file.type || 'application/octet-stream') => api<T>('POST', p, file, type);

export interface Me {
  kind: 'staff' | 'user';
  role: 'admin' | 'owner' | 'manager' | 'cashier' | 'waiter' | 'kitchen' | null;
  user?: { id: string; email: string; name: string; role: 'admin' | 'owner' };
  staff?: { id: string; name: string; role: 'owner' | 'manager' | 'cashier' | 'waiter' | 'kitchen' } | null;
  restaurant: { id: string; name: string; status: string } | null;
  outlet: { id: string; code: string; name: string; windowsApp?: boolean } | null;
  /** Outlets of this restaurant (more than one turns on the chain menu and the owner dashboard). */
  outletCount?: number;
  permissions: string[];
  /** 'hub' when served by the outlet's Windows app. */
  app?: 'cloud' | 'hub';
}
