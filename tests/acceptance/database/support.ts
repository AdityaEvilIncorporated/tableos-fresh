import { expect } from '@playwright/test';
import pg from 'pg';
import { ADMIN_SECRET, newApi, totp, type Api } from '../fixtures/api.ts';

/** The seeded support admin (docs/seed.md). */
export async function supportApi(): Promise<Api> {
  const api = await newApi();
  const r = await api.post('/api/auth/sign-in/email', { email: 'support@tableos.test', password: 'demo-support-pass' });
  expect(r.status, r.text).toBeLessThan(300);
  let v = await api.post('/api/auth/two-factor/verify-totp', { code: totp(ADMIN_SECRET) });
  if (v.status >= 300) v = await api.post('/api/auth/two-factor/verify-totp', { code: totp(ADMIN_SECRET) });
  expect(v.status, v.text).toBeLessThan(300);
  return api;
}

export async function withDb<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}
