/** Post-deploy checks. Each failure names the URL and what came back. */
export interface SmokeResult {
  url: string;
  ok: boolean;
  detail: string;
}

const INVALID_CODE = 'This table code is not valid. Please ask the staff.';

async function check(url: string, test: (r: Response, body: string) => string | null, timeoutMs: number): Promise<SmokeResult> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
    const body = await r.text();
    const problem = test(r, body);
    return { url, ok: !problem, detail: problem ?? `${r.status} OK` };
  } catch (e) {
    const err = e as Error & { cause?: { code?: string } };
    return { url, ok: false, detail: `no response (${err.cause?.code ?? err.name}: ${err.message})` };
  }
}

const isApp = (r: Response, body: string) =>
  r.status !== 200 ? `expected 200, got ${r.status}` : /<title>\s*TableOS\s*<\/title>/.test(body) ? null : 'expected the TableOS web app, got other content';

export async function smoke(base: string, timeoutMs = 10_000): Promise<SmokeResult[]> {
  const b = base.replace(/\/+$/, '');
  return Promise.all([
    check(`${b}/health`, (r, body) => (r.status === 200 && body.trim() === 'ok' ? null : `expected 200 "ok", got ${r.status} "${body.slice(0, 60)}"`), timeoutMs),
    check(`${b}/admin/login`, isApp, timeoutMs),
    check(`${b}/order/SMOKE-CHECK`, isApp, timeoutMs),
    check(`${b}/api/public/tables/SMOKE-CHECK/menu`, (r, body) => {
      if (r.status !== 404) return `expected 404, got ${r.status}`;
      try {
        return JSON.parse(body).error?.message === INVALID_CODE ? null : `expected the message "${INVALID_CODE}"`;
      } catch {
        return 'expected a JSON error body';
      }
    }, timeoutMs),
  ]);
}
