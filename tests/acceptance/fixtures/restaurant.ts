import { expect } from '@playwright/test';
import { Api, newApi, adminApi } from './api.ts';

const L = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const rl = (n: number) => Array.from({ length: n }, () => L[Math.floor(Math.random() * L.length)]).join('');
const rd = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join('');

export function restaurantPayload(over: Record<string, any> = {}) {
  const code = rl(4);
  return {
    name: `Test ${code} Kitchen`,
    address: '1 Test Road, Pune 411001',
    gstin: `27${rl(5)}${rd(4)}${rl(1)}1Z${rd(1)}`,
    fssai: rd(14),
    ownerEmail: `owner-${code.toLowerCase()}${rd(4)}@example.test`,
    outletCode: code,
    ...over,
  };
}

export async function createRestaurant(admin: Api, over: Record<string, any> = {}) {
  const p = restaurantPayload(over);
  const r = await admin.post('/api/admin/restaurants', p);
  expect(r.status, r.text).toBeLessThan(300);
  return { payload: p, res: r, id: (r.body.restaurant ?? r.body).id as string, inviteLink: (r.body.inviteLink ?? r.body.invite?.link) as string };
}

export const tokenOf = (link: string) => link.split('/invite/')[1];

/** Admin lists restaurants; returns the row for an outlet code. */
export async function findRestaurant(admin: Api, outletCode: string) {
  const r = await admin.get('/api/admin/restaurants');
  expect(r.status, r.text).toBe(200);
  const rows: any[] = r.body.restaurants ?? r.body;
  return rows.find((x) => (x.outletCode ?? x.outlet_code ?? x.outlet?.code) === outletCode);
}

export async function checklist(admin: Api, id: string): Promise<Record<string, string>> {
  const r = await admin.get(`/api/admin/restaurants/${id}`);
  expect(r.status, r.text).toBe(200);
  const items: any[] = (r.body.checklist ?? r.body.restaurant?.checklist) as any[];
  const out: Record<string, string> = {};
  for (const i of items) out[i.label ?? i.name ?? i.key] = i.done ? 'Done' : (i.status ?? 'Pending');
  return out;
}

export { newApi, adminApi };
