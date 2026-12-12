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

export async function api<T = any>(method: string, path: string, body?: unknown, contentType = 'application/json'): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? undefined : { 'content-type': contentType },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'offline', 'Could not reach TableOS. Check the internet connection, then try again.');
  }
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
export const del = <T = any>(p: string) => api<T>('DELETE', p);
export const postCsv = <T = any>(p: string, text: string) => api<T>('POST', p, text, 'text/csv');

export interface Me {
  kind: 'staff' | 'user';
  role: 'admin' | 'owner' | 'manager' | 'cashier' | 'waiter' | null;
  user?: { id: string; email: string; name: string; role: 'admin' | 'owner' };
  staff?: { id: string; name: string; role: 'owner' | 'manager' | 'cashier' | 'waiter' } | null;
  restaurant: { id: string; name: string; status: string } | null;
  outlet: { id: string; code: string; name: string; windowsApp?: boolean } | null;
  permissions: string[];
  /** 'hub' when served by the outlet's Windows app. */
  app?: 'cloud' | 'hub';
}
