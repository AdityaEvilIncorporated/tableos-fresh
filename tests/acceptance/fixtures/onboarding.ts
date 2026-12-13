import { expect } from '@playwright/test';
import { ADMIN_SECRET, newApi, totp, uniq, type Api } from './api.ts';

/** Signs in a seeded admin with the shared authenticator key. */
export async function adminAs(email: string, password: string): Promise<Api> {
  const api = await newApi();
  const r = await api.post('/api/auth/sign-in/email', { email, password });
  expect(r.status, r.text).toBeLessThan(300);
  let v = await api.post('/api/auth/two-factor/verify-totp', { code: totp(ADMIN_SECRET) });
  if (v.status >= 300) v = await api.post('/api/auth/two-factor/verify-totp', { code: totp(ADMIN_SECRET) });
  expect(v.status, v.text).toBeLessThan(300);
  return api;
}
export const agentApi = () => adminAs('agent@tableos.test', 'demo-agent-pass');
export const supportAdminApi = () => adminAs('support@tableos.test', 'demo-support-pass');

const digits = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join('');

/** The one-click create form (docs/onboarding-plan.md 7.1). */
export function quickPayload(over: Record<string, unknown> = {}) {
  const tag = uniq('q').slice(1, 6);
  return {
    name: `Quick ${tag} Kitchen`,
    ownerName: 'Anil Kumar',
    ownerPhone: `9${digits(9)}`,
    ownerEmail: `quick-${tag}@example.test`,
    city: 'Jaipur',
    outletName: 'C-Scheme',
    planId: 'starter',
    templateKey: 'dhaba',
    ...over,
  };
}

/** Accept an owner invite and sign in on a till as the owner. */
export async function joinAsOwner(inviteLink: string, email: string, pin = '7531'): Promise<Api> {
  const api = await newApi();
  const token = inviteLink.split('/invite/')[1];
  const pw = 'quick-owner-pass-1';
  const info = await api.get(`/api/invites/${token}`);
  const acc = await api.post(`/api/invites/${token}/accept`, { password: pw, confirmPassword: pw, pin, ...(info.body.needsEmail ? { email } : {}) });
  expect(acc.status, acc.text).toBeLessThan(300);
  expect((await api.post('/api/auth/sign-in/email', { email, password: pw })).status).toBeLessThan(300);
  const t = await api.post('/api/pos/terminals', { name: uniq('term') });
  expect(t.status, t.text).toBeLessThan(300);
  expect((await api.post('/api/pos/switch-user', { pin })).status).toBeLessThan(300);
  return api;
}
