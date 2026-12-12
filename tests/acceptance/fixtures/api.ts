import { request, APIRequestContext, expect } from '@playwright/test';
import { createHmac } from 'node:crypto';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

export const BASE = `http://localhost:${process.env.PORT}`;

export type Res = { status: number; body: any; text: string };

export class Api {
  constructor(public ctx: APIRequestContext) {}
  private async send(method: string, url: string, data?: any, headers?: Record<string, string>): Promise<Res> {
    const r = await this.ctx.fetch(url, { method, data, headers });
    const text = await r.text();
    let body: any = null;
    try { body = JSON.parse(text); } catch { body = null; }
    return { status: r.status(), body, text };
  }
  get(u: string) { return this.send('GET', u); }
  post(u: string, d: any = {}) { return this.send('POST', u, d); }
  put(u: string, d: any = {}) { return this.send('PUT', u, d); }
  patch(u: string, d: any = {}) { return this.send('PATCH', u, d); }
  del(u: string, d?: any) { return this.send('DELETE', u, d); }
  csv(u: string, text: string) { return this.send('POST', u, text, { 'content-type': 'text/csv' }); }
  dispose() { return this.ctx.dispose(); }
}

export async function newApi(baseURL = BASE): Promise<Api> {
  return new Api(await request.newContext({ baseURL }));
}

export function uniq(prefix = 'x') {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.slice(0, 10);
}

// ---------- TOTP (SHA-1, 6 digits, 30 s) ----------
function b32(s: string) {
  const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of s.replace(/=+$/, '').toUpperCase()) bits += a.indexOf(c).toString(2).padStart(5, '0');
  const out: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
}
export function totp(secret: string, atMs = Date.now()) {
  const counter = Math.floor(atMs / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', b32(secret)).update(buf).digest();
  const o = h[h.length - 1] & 0xf;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, '0');
}
export const ADMIN_SECRET = 'JBSWY3DPEHPK3PXP';

export async function adminApi(): Promise<Api> {
  const api = await newApi();
  const r = await api.post('/api/auth/sign-in/email', { email: 'admin@tableos.test', password: 'demo-admin-pass' });
  expect(r.status, r.text).toBeLessThan(300);
  let v = await api.post('/api/auth/two-factor/verify-totp', { code: totp(ADMIN_SECRET) });
  if (v.status >= 300) v = await api.post('/api/auth/two-factor/verify-totp', { code: totp(ADMIN_SECRET) });
  expect(v.status, v.text).toBeLessThan(300);
  return api;
}

// ---------- POS sessions ----------
export const OWNERS = {
  DEMO: { email: 'owner@demo.test', password: 'demo-owner-pass' },
  CAFE: { email: 'cafe-owner@demo.test', password: 'cafe-owner-pass' },
};

/** Owner signs in (registers the terminal), then switches to the staff PIN. */
export async function posApi(pin?: string, outlet: 'DEMO' | 'CAFE' = 'DEMO'): Promise<Api> {
  const api = await newApi();
  const r = await api.post('/api/auth/sign-in/email', OWNERS[outlet]);
  expect(r.status, r.text).toBeLessThan(300);
  const t = await api.post('/api/pos/terminals', { name: uniq('term') });
  expect(t.status, t.text).toBeLessThan(300);
  if (pin) {
    const s = await api.post('/api/pos/switch-user', { pin });
    expect(s.status, s.text).toBeLessThan(300);
  }
  return api;
}
export const owner = () => posApi('9999');
export const cashier = () => posApi('1111');
export const manager = () => posApi('2222');
export const waiter = () => posApi('3333');

// ---------- data helpers ----------
export function findByName(node: any, name: string): any {
  if (!node || typeof node !== 'object') return undefined;
  if (node.name === name && node.id !== undefined) return node;
  for (const v of Object.values(node)) {
    const f = findByName(v, name);
    if (f) return f;
  }
  return undefined;
}
export const paise = (o: any): number => o.pricePaise ?? o.price_paise ?? o.price;

export async function menuItem(api: Api, name: string) {
  const m = await api.get('/api/menu');
  expect(m.status).toBe(200);
  const it = findByName(m.body, name);
  expect(it, `menu item ${name}`).toBeTruthy();
  return it;
}

/** Owner creates a fresh table with a unique label and returns {id,label,code}. */
export async function newTable(ownerApi: Api, prefix = 'Z') {
  const label = uniq(prefix).slice(0, 10);
  const r = await ownerApi.post('/api/tables', { label, seats: 4 });
  expect(r.status, r.text).toBeLessThan(300);
  const t = r.body.table ?? r.body;
  return { id: t.id as string, label, code: t.code as string };
}
export async function tableStatus(api: Api, id: string) {
  const r = await api.get('/api/tables');
  const t = (r.body.tables ?? r.body).find((x: any) => x.id === id);
  return t?.status as string | undefined;
}

export type AddOpts = { qty?: number; variant?: string; addons?: string[]; note?: string };
export async function addItem(api: Api, tableId: string, name: string, o: AddOpts = {}) {
  const it = await menuItem(api, name);
  const body: any = { menuItemId: it.id, qty: o.qty ?? 1 };
  if (o.variant) body.variantId = (it.variants ?? []).find((v: any) => v.name === o.variant)?.id;
  if (o.addons) body.addonIds = o.addons.map((a) => (it.addons ?? []).find((x: any) => x.name === a)?.id);
  if (o.note) body.note = o.note;
  return api.post(`/api/tables/${tableId}/items`, body);
}
export const send = (api: Api, tableId: string) => api.post(`/api/tables/${tableId}/send`);

export const billTable = (api: Api, tableId: string, opts: any = {}) => api.post(`/api/tables/${tableId}/bill`, opts);
export const billOf = (r: Res) => r.body.bill ?? r.body;
export const pay = (api: Api, billId: string, method: string, amount?: number, extra: any = {}) =>
  api.post(`/api/bills/${billId}/payments`, { method, amount, ...extra });

/** Order items on a fresh table and bill it. */
export async function billedTable(ownerApi: Api, items: [string, AddOpts?][] = [['Paneer Tikka']], opts: any = {}) {
  const t = await newTable(ownerApi);
  for (const [n, o] of items) {
    const r = await addItem(ownerApi, t.id, n, o ?? {});
    expect(r.status, r.text).toBeLessThan(300);
  }
  const b = await billTable(ownerApi, t.id, opts);
  expect(b.status, b.text).toBeLessThan(300);
  return { table: t, bill: billOf(b), res: b };
}

/** Test-only clock control on the server (business-date tests). */
export async function setClock(api: Api, iso: string | null) {
  const r = await api.post('/api/test/clock', { now: iso });
  expect(r.status, 'POST /api/test/clock must exist in the test build').toBeLessThan(300);
}

export async function pollUntil<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 20000) {
  const end = Date.now() + ms;
  let v = await fn();
  while (!ok(v) && Date.now() < end) { await new Promise((r) => setTimeout(r, 500)); v = await fn(); }
  return v;
}

export async function uiSignIn(page: any, pin?: string) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(OWNERS.DEMO.email);
  await page.getByLabel('Password').fill(OWNERS.DEMO.password);
  await page.getByRole('button', { name: /sign in/i }).click();
  await page.waitForURL(/\/tables/, { timeout: 15000 }).catch(() => {});
  if (pin) {
    await page.goto('/tables');
    const f = page.getByLabel(/PIN/i).first();
    if (await f.isVisible().catch(() => false)) {
      await f.fill(pin);
      await page.getByRole('button', { name: /switch|enter|ok|continue/i }).first().click();
    }
  }
}

/** Load a module from the first candidate path that exists (app code is not ours to lay out). */
export async function loadApp(candidates: string[]): Promise<any> {
  const errs: string[] = [];
  for (const c of candidates) {
    try { return await import(pathToFileURL(path.resolve(__dirname, '..', c)).href); } catch (e: any) { errs.push(`${c}: ${e.message}`); }
  }
  throw new Error('Could not import app module. Tried:\n' + errs.join('\n'));
}
