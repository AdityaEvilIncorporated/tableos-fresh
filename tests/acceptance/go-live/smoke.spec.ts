import { test, expect } from '@playwright/test';
import { createServer } from 'node:net';
import { goLive } from './fake-gcloud.ts';

async function closedPort() {
  const s = createServer();
  try {
    return await new Promise<number>((res, rej) => {
      s.once('error', rej);
      s.listen(0, '127.0.0.1', () => res((s.address() as { port: number }).port));
    });
  } finally {
    await new Promise<void>((res) => s.close(() => res()));
  }
}

// `go-live smoke --url <base>` runs only the smoke checks.
test('smoke checks pass against the running app', () => {
  const r = goLive(['smoke', '--url', `http://localhost:${process.env.PORT}`]);
  expect(r.code, r.out).toBe(0);
  for (const p of ['/health', '/admin/login', '/order/SMOKE-CHECK']) expect(r.out).toContain(p);
});

test('smoke checks against a closed port exit 1 naming the URL', async () => {
  const port = await closedPort();
  const r = goLive(['smoke', '--url', `http://localhost:${port}`]);
  expect(r.code).toBe(1);
  expect(r.out).toContain(`http://localhost:${port}/health`);
});

test('public menu for an unknown code is the 404 the smoke check expects', async ({ request }) => {
  const r = await request.get('/api/public/tables/SMOKE-CHECK/menu');
  expect(r.status()).toBe(404);
});
