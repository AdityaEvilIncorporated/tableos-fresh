import { test, expect } from '@playwright/test';
import { goLive, MUTATING } from './fake-gcloud.ts';

const DRY = ['--billing-account', '000000-AAAAAA-BBBBBB', '--project', 'tableos-test'];

test('dry run creates nothing, lists resources and the exact closing line', () => {
  const r = goLive(DRY);
  expect(r.code, r.out).toBe(0);
  const mutating = r.fake.commands().filter((c) => MUTATING.test(c) && !/\b(describe|list)\b/.test(c));
  expect(mutating, 'dry run ran mutating gcloud commands').toEqual([]);
  expect(r.out).toContain('asia-south1');
  for (const word of ['Artifact Registry', 'Cloud SQL', 'Secret Manager', 'Cloud Run', 'service account'])
    expect(r.out.toLowerCase()).toContain(word.toLowerCase());
  expect(r.out).toContain('gcloud ');
  expect(r.out.trimEnd().endsWith('Dry run only. Nothing was created. Run again with --apply to create these resources.')).toBe(true);
});

test('dry run total equals the sum of the per-resource costs', () => {
  const r = goLive(DRY);
  const total = r.out.match(/Estimated monthly cost \(list prices, asia-south1\): US\$([0-9][0-9,]*(?:\.[0-9]+)?)/);
  expect(total, r.out).toBeTruthy();
  const per = [...r.out.matchAll(/US\$([0-9][0-9,]*(?:\.[0-9]+)?)/g)].map((m) => Number(m[1].replace(/,/g, '')));
  const totalVal = Number(total![1].replace(/,/g, ''));
  const rest = per.slice(0, -1);
  expect(rest.length).toBeGreaterThan(0);
  expect(Math.abs(rest.reduce((a, b) => a + b, 0) - totalVal)).toBeLessThan(0.011);
});

test('missing --project exits 2', () => {
  const r = goLive(['--billing-account', '000000-AAAAAA-BBBBBB']);
  expect(r.code).toBe(2);
  expect(r.out).toContain('Missing --project.');
});

test('apply runs create commands in order, ending with migration job then deploy, and smoke checks', () => {
  const r = goLive([...DRY, '--apply', '--admin-email', 'admin@example.com']);
  expect(r.code, r.out).toBe(0);
  const cmds = r.fake.commands().filter((c) => /\b(create|deploy|submit|enable)\b/.test(c));
  const idx = (re: RegExp) => cmds.findIndex((c) => re.test(c));
  const order = [/billing/, /services enable/, /artifacts repositories create/, /(builds submit|docker)/, /sql instances create/, /secrets create/, /iam service-accounts create/, /run jobs (create|deploy)/, /run (services )?deploy/];
  const positions = order.map(idx);
  expect(positions.every((p) => p >= 0), JSON.stringify(positions)).toBe(true);
  expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  expect(r.out).toContain('Admin setup link:');
  expect(r.out).toMatch(/TableOS is live at http/);
});

test('second apply skips existing resources and still deploys and smoke-checks', () => {
  const r = goLive([...DRY, '--apply', '--admin-email', 'admin@example.com'], { FAKE_EXISTS: '1' });
  expect(r.code, r.out).toBe(0);
  expect((r.out.match(/exists, skipping/g) ?? []).length).toBeGreaterThanOrEqual(6);
  expect(r.fake.commands().some((c) => /run (services )?deploy/.test(c))).toBe(true);
  expect(r.out).toMatch(/TableOS is live at http/);
});

test('teardown requires a matching --confirm and never deletes the project', () => {
  const noConfirm = goLive(['teardown', '--project', 'p', '--apply']);
  expect(noConfirm.code).toBe(2);
  expect(noConfirm.out).toContain('This deletes all restaurant data. Add --confirm p to continue.');
  expect(noConfirm.fake.commands().filter((c) => /\bdelete\b/.test(c))).toEqual([]);

  const ok = goLive(['teardown', '--project', 'p', '--apply', '--confirm', 'p'], { FAKE_EXISTS: '1' });
  expect(ok.code, ok.out).toBe(0);
  const cmds = ok.fake.commands();
  expect(cmds.some((c) => /delete/.test(c))).toBe(true);
  expect(cmds.some((c) => /projects delete/.test(c))).toBe(false);
});

test('update without --apply only prints the plan', () => {
  const r = goLive(['update', '--project', 'tableos-test']);
  expect(r.code, r.out).toBe(0);
  expect(r.fake.commands().filter((c) => /\b(deploy|submit|update|create)\b/.test(c) && !/describe/.test(c))).toEqual([]);
});

test('dry run names every resource and never deploys without both IDs', () => {
  const r = goLive(['--project', 'tableos-test']);
  expect(r.code).toBe(2);
  expect(r.out).toContain('Missing --billing-account.');
  expect(r.fake.commands()).toEqual([]);
  const dry = goLive(DRY);
  for (const w of ['billing account', 'Enable APIs', 'PostgreSQL 16', 'Container image', 'tableos-migrate']) expect(dry.out).toContain(w);
});
