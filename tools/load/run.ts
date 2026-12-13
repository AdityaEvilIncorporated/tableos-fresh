/**
 * Load test (C8): every till from tools/load/seed-load.ts works at once against a running server, the way a busy
 * service does: look at tables, add items, bill, take payment. Prints latency per step and writes JSON results.
 *
 *   npm run load:run -- --url http://127.0.0.1:3000 [--tills tmp/load-tills.json] [--rounds 5] [--think-ms 0] [--out tmp/load-result.json]
 *
 * Only for staging or a local server with load data. It never runs against production (refuses NODE_ENV=production).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STAFF_COOKIE, TERMINAL_COOKIE } from '../../src/api/middleware/pos.ts';
import { ids } from '../../src/db/seed-data.ts';
import type { LoadTill } from './seed-load.ts';

type Step = 'tables' | 'add' | 'bill' | 'pay' | 'signin';
export interface LoadResult {
  tills: number;
  restaurants: number;
  rounds: number;
  seconds: number;
  requests: number;
  errors: number;
  errorSamples: string[];
  bills: number;
  billsPerMinute: number;
  steps: Record<Step, { count: number; p50: number; p95: number; p99: number; max: number }>;
}

function pct(sorted: number[], p: number) {
  if (!sorted.length) return 0;
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]);
}

/** A cookie jar of one till. */
class Till {
  private cookies: Record<string, string>;
  constructor(private base: string, readonly t: LoadTill) {
    this.cookies = { [TERMINAL_COOKIE]: t.token };
  }
  async call(method: string, p: string, body?: unknown) {
    const res = await fetch(new URL(p, this.base), {
      method,
      headers: {
        'content-type': 'application/json',
        cookie: Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; '),
        origin: this.base,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      this.cookies[kv.slice(0, i)] = kv.slice(i + 1);
    }
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, json, text };
  }
}

export async function runLoad(o: { url: string; tills: LoadTill[]; rounds: number; thinkMs?: number; log?: (s: string) => void }): Promise<LoadResult> {
  if (process.env.NODE_ENV === 'production') throw new Error('The load test never runs with NODE_ENV=production.');
  const log = o.log ?? console.log;
  const times: Record<Step, number[]> = { tables: [], add: [], bill: [], pay: [], signin: [] };
  const errors: string[] = [];
  let requests = 0;
  let bills = 0;
  const timed = async <T>(step: Step, fn: () => Promise<{ status: number; text: string } & T>, ok = (s: number) => s < 300) => {
    const t0 = performance.now();
    const r = await fn();
    times[step].push(performance.now() - t0);
    requests++;
    if (!ok(r.status)) {
      errors.push(`${step} ${r.status} ${r.text.slice(0, 160)}`);
      return null;
    }
    return r;
  };
  const byOutlet = new Map<string, number>();
  const started = performance.now();
  await Promise.all(
    o.tills.map(async (t) => {
      const n = byOutlet.get(t.code) ?? 0;
      byOutlet.set(t.code, n + 1);
      const till = new Till(o.url, t);
      // Tills start and pause at random, as real ones do (no thundering herd).
      const pause = () => (o.thinkMs ? new Promise((r) => setTimeout(r, o.thinkMs! * (0.5 + Math.random()))) : Promise.resolve());
      if (o.thinkMs) await new Promise((r) => setTimeout(r, Math.random() * o.thinkMs!));
      if (!(await timed('signin', () => till.call('POST', '/api/pos/switch-user', { pin: t.pin })))) return;
      // Each till keeps to its own two tables, as waiters do.
      const myTables = [ids.table(t.code, `T${n * 2 + 1}`), ids.table(t.code, `T${n * 2 + 2}`)];
      for (let i = 0; i < o.rounds; i++) {
        const table = myTables[i % 2];
        await timed('tables', () => till.call('GET', '/api/tables'));
        const item = ids.item(t.code, `Item ${String(((i * 7 + n) % 30) + 1).padStart(2, '0')}`);
        if (!(await timed('add', () => till.call('POST', `/api/tables/${table}/items`, { menuItemId: item, qty: 1 + (i % 2) })))) continue;
        const b = await timed('bill', () => till.call('POST', `/api/tables/${table}/bill`, {}));
        if (!b) continue;
        const billId = (b as unknown as { json: { bill: { id: string } } }).json.bill.id;
        if (await timed('pay', () => till.call('POST', `/api/bills/${billId}/payments`, { method: i % 3 ? 'cash' : 'upi', reference: 'LOAD' }))) bills++;
        await pause();
      }
    }),
  );
  const seconds = (performance.now() - started) / 1000;
  const steps = Object.fromEntries(
    Object.entries(times).map(([k, v]) => {
      const s = [...v].sort((a, b) => a - b);
      return [k, { count: s.length, p50: pct(s, 50), p95: pct(s, 95), p99: pct(s, 99), max: Math.round(s.at(-1) ?? 0) }];
    }),
  ) as LoadResult['steps'];
  const result: LoadResult = {
    tills: o.tills.length,
    restaurants: byOutlet.size,
    rounds: o.rounds,
    seconds: Math.round(seconds * 10) / 10,
    requests,
    errors: errors.length,
    errorSamples: [...new Set(errors)].slice(0, 5),
    bills,
    billsPerMinute: Math.round((bills / seconds) * 60),
    steps,
  };
  log(`${result.tills} tills at ${result.restaurants} restaurants, ${result.rounds} rounds: ${result.bills} bills in ${result.seconds} s (${result.billsPerMinute} a minute), ${result.errors} errors.`);
  for (const [k, v] of Object.entries(steps)) log(`  ${k.padEnd(7)} n=${v.count} p50=${v.p50} ms p95=${v.p95} ms p99=${v.p99} ms max=${v.max} ms`);
  for (const e of result.errorSamples) log(`  error: ${e}`);
  return result;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const url = arg('url') ?? 'http://127.0.0.1:3000';
  const file = arg('tills') ?? 'tmp/load-tills.json';
  const { tills } = JSON.parse(readFileSync(file, 'utf8')) as { tills: LoadTill[] };
  runLoad({ url, tills, rounds: Number(arg('rounds') ?? 5), thinkMs: Number(arg('think-ms') ?? 0) })
    .then((r) => {
      writeFileSync(arg('out') ?? 'tmp/load-result.json', JSON.stringify(r, null, 2));
      process.exit(r.errors ? 1 : 0);
    })
    .catch((e) => {
      console.error(`Load test failed: ${e.message}`);
      process.exit(1);
    });
}
