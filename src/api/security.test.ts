import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getOwnerPool } from '../db/pg.ts';
import { seed } from '../db/seed.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';
import { createApp } from './app.ts';
import { CSP, Limiter, PUBLIC_ORDERS_LIMIT, TOO_MANY_CODES, resetSecurityLimits } from './middleware/security.ts';
import { TOO_MANY_APPROVER_PINS } from '../core/limiter.ts';
import { resetSignInLimits } from './routes/auth.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

describe('limiter', () => {
  it('blocks after the allowance and forgets after the window', () => {
    const l = new Limiter(3, 1000);
    for (let i = 0; i < 3; i++) {
      expect(l.blocked('a', 0)).toBe(false);
      l.hit('a', 0);
    }
    expect(l.blocked('a', 500)).toBe(true);
    expect(l.blocked('b', 500)).toBe(false);
    expect(l.blocked('a', 1001)).toBe(false);
  });
});

describe('security headers and request limits (no database)', () => {
  const app = createApp({ mode: 'hub', testClock: false });

  it('sends security headers on pages and API answers', async () => {
    const r = await app.request('/health');
    expect(r.headers.get('content-security-policy')).toBe(CSP);
    expect(CSP).toContain("frame-ancestors 'none'");
    expect(CSP).toContain("script-src 'self'");
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('x-frame-options')).toBe('DENY');
    expect(r.headers.get('referrer-policy')).toBe('same-origin');
    const api = await app.request('/api/version');
    expect(api.headers.get('cache-control')).toBe('no-store');
  });

  it('refuses request bodies over 2 MB with a plain message', async () => {
    const big = 'x'.repeat(2 * 1024 * 1024 + 10);
    const r = await app.request('/api/tables', { method: 'POST', body: big, headers: { 'content-type': 'application/json' } });
    expect(r.status).toBe(413);
    const b = (await r.json()) as { error: { code: string; message: string } };
    expect(b.error.code).toBe('too_large');
    expect(b.error.message).toMatch(/too large .* Send less data at once/);
  });

  it('does not offer the test clock when it is off', async () => {
    const r = await app.request('/api/test/clock', { method: 'POST', body: JSON.stringify({ now: '2030-01-01T00:00:00Z' }), headers: { 'content-type': 'application/json' } });
    expect(r.status).toBe(404);
  });
});

describe('no secrets in the repository', () => {
  it('has no private keys, cloud keys or tokens in tracked files', () => {
    let files: string[];
    try {
      files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
    } catch {
      return; // not a git checkout (e.g. a source zip)
    }
    const patterns: [string, RegExp][] = [
      ['private key', /-----BEGIN (RSA |EC |OPENSSH |DSA |)PRIVATE KEY-----/],
      ['Google API key', /AIza[0-9A-Za-z_-]{35}/],
      ['Google service account', /"type":\s*"service_account"/],
      ['AWS key', /AKIA[0-9A-Z]{16}/],
      ['GitHub token', /\b(ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{30,}/],
      ['Slack token', /xox[abpr]-[A-Za-z0-9-]{10,}/],
      ['Stripe key', /\b(sk|rk)_live_[A-Za-z0-9]{10,}/],
      ['SMTP URL with password', /smtps?:\/\/[^:\s'"`/]+:[^@\s'"`]{6,}@(?!example|localhost|127\.)/],
    ];
    const found: string[] = [];
    for (const f of files) {
      const full = path.join(root, f);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size > 2_000_000 || /\.(png|ico|woff2?|zip|exe|db)$/i.test(f) || f.endsWith('package-lock.json')) continue;
      const text = readFileSync(full, 'utf8');
      for (const [name, re] of patterns) if (re.test(text)) found.push(`${f}: ${name}`);
    }
    expect(found).toEqual([]);
    expect(files.filter((f) => /(^|\/)\.env($|\.(?!example$))/.test(f))).toEqual([]);
  });
});

describe.skipIf(!hasDb)('security on the cloud server', () => {
  let s: TestServer;

  beforeAll(async () => {
    await seed();
    s = await startTestServer();
    resetSignInLimits();
    resetSecurityLimits();
  }, 60_000);
  afterAll(async () => {
    resetSecurityLimits();
    resetSignInLimits();
    await s.close();
  });

  it('forces row-level security on every table that holds restaurant data', async () => {
    const r = await getOwnerPool().query(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
              EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'tenant_isolation') AS isolated
         FROM pg_class c
        WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace
          AND (EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'restaurant_id' AND NOT a.attisdropped)
               OR c.relname = 'restaurants')`,
    );
    expect(r.rows.length).toBeGreaterThan(10);
    const open = r.rows.filter((x) => !x.relrowsecurity || !x.relforcerowsecurity || !x.isolated).map((x) => x.relname);
    expect(open).toEqual([]);
  });

  it('keeps the app database role out of tables without a restaurant', async () => {
    // Tables without restaurant_id (sign-in, invites, counters of the control center) must not be readable by the app role.
    const r = await getOwnerPool().query(
      `SELECT c.relname FROM pg_class c
        WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace AND c.relname <> 'restaurants'
          AND NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'restaurant_id' AND NOT a.attisdropped)
          AND has_table_privilege('tableos_app', c.oid, 'SELECT')`,
    );
    // Shared lookups the app role reads on purpose (no restaurant data in them).
    const allowed = ['schema_migrations', 'sync_receipts'];
    expect(r.rows.map((x) => x.relname).filter((n) => !allowed.includes(n))).toEqual([]);
  });

  it('limits wrong admin authenticator codes', async () => {
    const c = createClient(s.url);
    for (let i = 0; i < 10; i++) {
      const r = await c.post('/api/auth/two-factor/verify-totp', { code: '000000' });
      expect(r.status).toBe(401);
    }
    const r = await c.post('/api/auth/two-factor/verify-totp', { code: '000000' });
    expect(r.status).toBe(429);
    expect(r.body.error.message).toBe(TOO_MANY_CODES);
    resetSecurityLimits();
  });

  it('limits wrong owner passwords on the Windows app connect, like the sign-in page', async () => {
    const c = createClient(s.url);
    for (let i = 0; i < 10; i++) {
      const r = await c.post('/api/hub/register', { email: 'owner@demo.test', password: `wrong-password-${i}` });
      expect(r.status).toBe(401);
    }
    const r = await c.post('/api/hub/register', { email: 'owner@demo.test', password: 'demo-owner-pass' });
    expect(r.status).toBe(429);
    expect(r.body.error.message).toMatch(/Wait 15 minutes/);
    // The sign-in page shares the same count.
    expect((await c.post('/api/auth/sign-in/email', { email: 'owner@demo.test', password: 'demo-owner-pass' })).status).toBe(429);
    resetSignInLimits();
  });

  it('limits wrong approval PINs from a cashier', async () => {
    const owner = createClient(s.url);
    expect((await owner.post('/api/auth/sign-in/email', { email: 'owner@demo.test', password: 'demo-owner-pass' })).status).toBe(200);
    expect((await owner.post('/api/pos/terminals', { name: 'Security test' })).status).toBe(201);
    const label = `S${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    const t = await owner.post('/api/tables', { label });
    expect(t.status, t.text).toBe(201);
    const tableId = t.body.table.id as string;
    const menu = await owner.get('/api/menu');
    const item = (menu.body.categories as { items: { id: string; variants: unknown[] }[] }[]).flatMap((c) => c.items).find((i) => !i.variants?.length)!;
    expect((await owner.post('/api/pos/switch-user', { pin: '1111' })).status).toBe(200); // Arjun, cashier
    const added = await owner.post(`/api/tables/${tableId}/items`, { menuItemId: item.id, qty: 1 });
    expect(added.status, added.text).toBe(201);
    const ask = () => owner.post(`/api/tables/${tableId}/bill`, { discount: { type: 'amount', value: 100 }, approverPin: '0000' });
    for (let i = 0; i < 5; i++) expect((await ask()).status).toBe(403);
    const blocked = await owner.post(`/api/tables/${tableId}/bill`, { discount: { type: 'amount', value: 100 }, approverPin: '2222' });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.message).toBe(TOO_MANY_APPROVER_PINS);
    resetSecurityLimits();
    // Clean up: remove the unsent line so the table is free, then delete it.
    expect((await owner.post('/api/pos/switch-user', { pin: '9999' })).status).toBe(200);
    const order = await owner.get(`/api/tables/${tableId}/order`);
    for (const l of order.body.order?.lines ?? order.body.lines ?? []) await owner.del(`/api/order-items/${l.id}`);
    await owner.del(`/api/tables/${tableId}`);
  });

  it('limits QR orders per phone when limits are on', async () => {
    const app = createApp({ rateLimits: true, testClock: false });
    let last: Response | undefined;
    for (let i = 0; i < 21; i++) {
      last = await app.request('/api/public/tables/NOPE-1/orders', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
      if (i < 20) expect(last.status).toBe(404);
    }
    expect(last!.status).toBe(429);
    expect(((await last!.json()) as { error: { message: string } }).error.message).toBe(PUBLIC_ORDERS_LIMIT);
    resetSecurityLimits();
  });
});
