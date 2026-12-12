import { test, expect } from '@playwright/test';
import { posApi, newApi, OWNERS, uniq } from '../fixtures/api.ts';

const names = (me: any) => me.body.permissions as string[];

test('owner creates a terminal and switches to cashier PIN 1111', async () => {
  const api = await posApi();
  try {
    const r = await api.post('/api/pos/switch-user', { pin: '1111' });
    expect(r.status).toBeLessThan(300);
    const me = await api.get('/api/me');
    expect(me.status).toBe(200);
    const j = JSON.stringify(me.body);
    expect(j).toContain('Arjun');
    expect(j).toContain('cashier');
    expect(j).toContain('DEMO');
  } finally { await api.dispose(); }
});

test('wrong PIN counts down, then lockout refuses even the right PIN', async () => {
  const api = await posApi();
  try {
    const first = await api.post('/api/pos/switch-user', { pin: '0000' });
    expect(first.status).toBe(401);
    expect(first.body.error.message).toBe('Wrong PIN. 4 attempts left.');
    for (let i = 0; i < 4; i++) await api.post('/api/pos/switch-user', { pin: '0000' });
    const locked = await api.post('/api/pos/switch-user', { pin: '1111' });
    expect(locked.status).toBe(429);
    expect(locked.body.error.message).toBe('Too many wrong PINs. Try again in 5 minutes.');
  } finally { await api.dispose(); }
});

test('permissions: waiter, manager and owner', async () => {
  const w = await posApi('3333');
  const m = await posApi('2222');
  const o = await posApi('9999');
  try {
    const wp = names(await w.get('/api/me'));
    for (const p of ['discount.apply', 'bill.void', 'bill.refund', 'reports.view', 'approval.give']) expect(wp).not.toContain(p);
    expect(wp).toContain('orders.take');
    const mp = names(await m.get('/api/me'));
    for (const p of ['discount.apply', 'bill.void', 'bill.refund', 'reports.view']) expect(mp).toContain(p);
    const me = await o.get('/api/me');
    expect(JSON.stringify(me.body)).toContain('Priya');
    expect(JSON.stringify(me.body)).toContain('owner');
    expect(names(me)).toContain('staff.manage');
  } finally { await Promise.all([w.dispose(), m.dispose(), o.dispose()]); }
});

test('owner sign-in with wrong password is refused with the specified message', async () => {
  const api = await newApi();
  try {
    const r = await api.post('/api/auth/sign-in/email', { email: OWNERS.DEMO.email, password: 'wrong-password-1' });
    expect(r.status).toBe(401);
    expect(r.body.error.message).toBe('Email or password is not correct.');
  } finally { await api.dispose(); }
});

test('owner creates staff; duplicate PIN is 409; waiter cannot manage staff', async () => {
  const o = await posApi('9999');
  const w = await posApi('3333');
  const name = uniq('Neha');
  const pin = String(4000 + Math.floor(Math.random() * 999));
  try {
    const c = await o.post('/api/staff', { name, role: 'cashier', pin });
    expect(c.status, c.text).toBeLessThan(300);
    const s = await posApi();
    try {
      const sw = await s.post('/api/pos/switch-user', { pin });
      expect(sw.status).toBeLessThan(300);
      expect(JSON.stringify((await s.get('/api/me')).body)).toContain(name);
    } finally { await s.dispose(); }
    const dup = await o.post('/api/staff', { name: uniq('Dup'), role: 'waiter', pin: '1111' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.message).toBe('This PIN is already used by another staff member. Choose a different PIN.');
    const denied = await w.post('/api/staff', { name: uniq('X'), role: 'waiter', pin: '7171' });
    expect(denied.status).toBe(403);
    const list = await o.get('/api/staff');
    expect(JSON.stringify(list.body)).toContain('Priya');
  } finally { await o.dispose(); await w.dispose(); }
});
