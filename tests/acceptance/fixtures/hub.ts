import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request, expect } from '@playwright/test';
import { startTestHub } from '../../../src/hub/testing.ts';
import { Api, BASE, newApi } from './api.ts';

/**
 * The outlet hub runs in this test process through `startTestHub`.
 * Requests carrying `x-tableos-local-key: <localKey>` are the billing PC's own window (no pairing needed).
 * startTestHub rejects with the spec message when Connect this PC is refused.
 */
export type HubOpts = {
  dataDir?: string; serverUrl?: string; email?: string; password?: string;
  mode?: 'connect' | 'restore' | 'existing'; syncIntervalMs?: number;
};

export type Hub = {
  url: string; dataDir: string; localKey: string; pairingCode: string;
  stop(): Promise<void>; kill(): Promise<void>; sync(): Promise<void>; syncStatus(): Promise<string>;
  listBackups(): Promise<string[]> | string[]; restoreBackup(n: string): Promise<void>; backupNow(): Promise<void>; resendLastBatch(): Promise<void>;
  api: Api;
};

export const freshDir = () => mkdtempSync(join(tmpdir(), 'tableos-hub-'));

export async function startHub(o: HubOpts = {}): Promise<Hub> {
  const h = await startTestHub({
    dataDir: o.dataDir ?? freshDir(),
    serverUrl: o.serverUrl ?? BASE,
    email: o.email ?? 'owner@demo.test',
    password: o.password ?? 'demo-owner-pass',
    mode: o.mode ?? 'connect',
    syncIntervalMs: o.syncIntervalMs,
  });
  const ctx = await request.newContext({ baseURL: h.url, extraHTTPHeaders: { 'x-tableos-local-key': h.localKey } });
  return Object.assign(h, { api: new Api(ctx) }) as unknown as Hub;
}

/** Take over DEMO whether or not a hub is already registered for it. */
export async function startDemoHub(o: HubOpts = {}) {
  try { return await startHub({ ...o, mode: 'connect' }); } catch (e: any) {
    if (!String(e?.message).includes('already has a Windows app')) throw e;
    return startHub({ ...o, mode: 'restore' });
  }
}

export async function hubPin(h: Hub, pin: string) {
  const r = await h.api.post('/api/pos/switch-user', { pin });
  expect(r.status, r.text).toBeLessThan(300);
}

/** A client that has neither the local key nor a pairing (e.g. a waiter's phone before pairing). */
export async function phoneClient(h: Hub) {
  return new Api(await request.newContext({ baseURL: h.url }));
}
export { newApi };
