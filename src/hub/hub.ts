import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import { setCookie } from 'hono/cookie';
import { APP_VERSION, type AppEnv } from '../api/app.ts';
import { TERMINAL_COOKIE, newToken, tokenHash } from '../api/middleware/pos.ts';
import { AppError, badRequest } from '../core/errors.ts';
import { Limiter } from '../core/limiter.ts';
import { clientIp } from '../api/middleware/security.ts';
import { createClock, type Clock } from '../core/clock.ts';
import { runInHub, type HubContext } from '../db/context.ts';
import { SqliteStore } from '../db/sqlite-adapter.ts';
import { migrateSqlite, openSqlite, type SqliteDb } from '../db/sqlite.ts';
import type { Snapshot } from '../db/sync-tables.ts';
import { createTransport } from '../escpos/transports.ts';
import { buildApp, listen, type Running } from '../server/index.ts';
import { backupLabel, backupNow, listBackups, restoreWarning } from './backups.ts';
import { applySnapshot, ensureSyncTriggers, getMeta, setMeta } from './store.ts';
import { hubEntitlements, noteClock, storeEntitlements } from './entitlements.ts';
import { featureStatus } from '../shared/entitlements.ts';
import { SyncClient, cloudFetch } from './sync-client.ts';
import { rolloutUpTo, updateBlockers } from './updates.ts';
import type { UpdateStatusView } from '../shared/updates.ts';

export const HUB_PORT = 8787;
export const SYNC_EVERY_MS = 15_000;
export const BACKUP_EVERY_MS = 30 * 60_000;
export const CLOCK_TICK_MS = 60_000;
/** Compare pairing codes in constant time. */
const sameCode = (a: string, b: string) => a.length === b.length && b.length > 0 && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export const WRONG_PAIRING = 'That pairing code is not correct. Check the code on the billing PC.';
export const NOT_SET_UP = 'This PC is not set up yet. Connect it or restore the outlet first.';

export interface HubOptions {
  dataDir: string;
  /** 'connect' and 'restore' run first-time setup against the cloud; 'existing' opens what is on disk. */
  mode: 'connect' | 'restore' | 'existing';
  serverUrl?: string;
  email?: string;
  password?: string;
  /** The outlet to connect when the owner runs several (its code, such as SRK2). */
  outletCode?: string;
  port?: number;
  host?: string;
  localKey?: string;
  syncIntervalMs?: number;
  clock?: Clock;
  webDir?: string;
  /** The Windows app's own version (reported to the cloud); the server's version when not set. */
  appVersion?: string;
  /** The Windows app's updater, for the Updates screen (absent outside the Windows app). */
  updates?: UpdatesBridge;
}

/** What the Electron updater offers the hub's Updates screen. */
export interface UpdatesBridge {
  status(): Omit<UpdateStatusView, 'blockers'>;
  checkNow(): Promise<void>;
  notesSeen(): void;
}

export interface Hub {
  url: string;
  port: number;
  dataDir: string;
  localKey: string;
  pairingCode: string;
  address: string;
  stop(): Promise<void>;
  kill(): Promise<void>;
  sync(): Promise<void>;
  syncStatus(): Promise<string>;
  listBackups(): string[];
  backupNow(): Promise<void>;
  restoreBackup(name: string): Promise<void>;
  resendLastBatch(): Promise<void>;
  /** Why an app update cannot install now (empty when it can). */
  updateBlockers(): string[];
  /** The newest app version the staged rollout allows for this outlet. */
  rolloutUpTo(): string | null;
}

const dbFile = (dataDir: string) => path.join(dataDir, 'tableos.db');

function openStore(dataDir: string) {
  mkdirSync(dataDir, { recursive: true });
  const db = openSqlite(dbFile(dataDir));
  migrateSqlite(db);
  ensureSyncTriggers(db);
  return db;
}

/** The PC's address on the outlet Wi-Fi, for waiter phones. */
export function lanAddress(port: number) {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) return `http://${a.address}:${port}`;
  }
  return `http://localhost:${port}`;
}

/** First run: ask the cloud for this outlet and load its snapshot. Rejects with the cloud's message when refused. */
async function setUp(db: SqliteDb, o: HubOptions, now: () => Date) {
  if (!o.serverUrl) throw new Error('Enter the TableOS server address.');
  const res = await cloudFetch<{ token: string; terminalId: string; snapshot: Snapshot }>(o.serverUrl, o.mode === 'restore' ? '/api/hub/restore' : '/api/hub/register', {
    method: 'POST',
    body: JSON.stringify({ email: o.email, password: o.password, outletCode: o.outletCode || undefined, name: 'Billing PC' }),
  });
  db.transaction(() => {
    applySnapshot(db, res.snapshot);
    setMeta(db, 'server_url', o.serverUrl!);
    setMeta(db, 'token', res.token);
    setMeta(db, 'terminal_id', res.terminalId);
    setMeta(db, 'restaurant_id', String(res.snapshot.restaurant.id));
    setMeta(db, 'outlet_id', String(res.snapshot.outlet.id));
    // Connect and restore always start from the snapshot that came with them.
    setMeta(db, 'entitlements', null);
    storeEntitlements(db, res.snapshot.entitlements, now());
    setMeta(db, 'replaced', null);
    setMeta(db, 'needs_resync', null);
    if (!getMeta(db, 'pairing_code')) setMeta(db, 'pairing_code', String(randomInt(0, 1_000_000)).padStart(6, '0'));
  }).immediate();
}

/** The outlet hub: the TableOS Windows app's local server over SQLite. */
export async function createHub(o: HubOptions): Promise<Hub> {
  const store = new SqliteStore(openStore(o.dataDir));
  const clock = o.clock ?? createClock();
  if (o.mode !== 'existing') {
    try {
      await setUp(store.db, o, () => clock.now());
    } catch (e) {
      store.db.close();
      throw e;
    }
  } else if (!getMeta(store.db, 'token')) {
    store.db.close();
    throw new Error(NOT_SET_UP);
  }
  // A changed server address (for example a test pointing at an unreachable one) is kept for this run.
  if (o.mode === 'existing' && o.serverUrl) setMeta(store.db, 'server_url', o.serverUrl);

  const localKey = o.localKey ?? randomBytes(24).toString('base64url');
  const sync = new SyncClient(store, { appVersion: o.appVersion ?? APP_VERSION, dataDir: o.dataDir, now: () => clock.now() });
  const ctx: HubContext = {
    store,
    localKey,
    transport: createTransport({ allowNetwork: true, virtualDir: path.join(o.dataDir, 'prints'), timeoutMs: 5000 }),
    billingBlocked: () => Boolean(getMeta(store.db, 'needs_resync')),
    features: (now) => hubEntitlements(store.db, now, !sync.isOffline),
  };
  const pairingCode = () => getMeta(store.db, 'pairing_code') ?? '';

  // Pairing and status, served only by the hub.
  const local = new Hono<AppEnv>();
  const wrongPairing = new Limiter(10, 10 * 60_000);
  const wrongPairingAll = new Limiter(50, 10 * 60_000);
  const pair = async (c: Context<AppEnv>) => {
    const body = (await c.req.json().catch(() => null)) as { code?: unknown } | null;
    if (!body || typeof body !== 'object') throw badRequest('Send the pairing code as JSON.', 'invalid_json');
    // The phone's own Wi-Fi address (never a header it could change), plus a cap for all phones together,
    // so the 6-digit code cannot be guessed from many addresses at once.
    const who = clientIp(c, { trustProxy: false });
    if (wrongPairing.blocked(who) || wrongPairingAll.blocked('all')) {
      throw new AppError(429, 'too_many_attempts', 'Too many wrong codes. Wait 10 minutes, then try again.');
    }
    if (typeof body.code !== 'string' || !sameCode(body.code.trim(), pairingCode())) {
      wrongPairing.hit(who);
      wrongPairingAll.hit('all');
      throw new AppError(401, 'wrong_pairing_code', WRONG_PAIRING);
    }
    const token = newToken();
    const outletId = getMeta(store.db, 'outlet_id')!;
    const restaurantId = getMeta(store.db, 'restaurant_id')!;
    await store.tx((tx) =>
      tx.query(`INSERT INTO terminals(restaurant_id, outlet_id, kind, name, token_hash, last_seen_at) VALUES ($1, $2, 'phone', 'Phone', $3, $4)`, [
        restaurantId, outletId, tokenHash(token), new Date(),
      ]),
    );
    setCookie(c, TERMINAL_COOKIE, token, { httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 365 * 24 * 3600 });
    return c.json({ message: 'This phone is paired. Enter your PIN.' });
  };
  local.post('/pair', pair);
  local.post('/hub/pair', pair);
  local.get('/hub/status', (c) => {
    const own = c.req.header('x-tableos-local-key') === localKey;
    return c.json({
      sync: sync.status(),
      online: !sync.isOffline,
      pending: sync.pending(),
      address: running ? lanAddress(running.port) : null,
      pairingCode: own ? pairingCode() : undefined,
      billingBlocked: ctx.billingBlocked(),
      features: featureStatus(ctx.features(clock.now())),
    });
  });
  local.get('/hub/backups', (c) => {
    if (c.req.header('x-tableos-local-key') !== localKey) throw new AppError(403, 'local_only', 'Backups are managed on the billing PC. Open Backups there.');
    return c.json({ backups: listBackups(o.dataDir).reverse().map((name) => ({ name, label: backupLabel(name), warning: restoreWarning(name) })) });
  });
  local.post('/hub/restore-backup', async (c) => {
    if (c.req.header('x-tableos-local-key') !== localKey) throw new AppError(403, 'local_only', 'Backups are managed on the billing PC. Open Backups there.');
    const body = (await c.req.json().catch(() => ({}))) as { name?: unknown };
    await restore(String(body.name ?? ''));
    return c.json({ message: 'Restored from backup. Connect to the internet once so invoice numbers continue correctly.' });
  });

  // Windows app updates (Wave 0 task 0.6): status and release notes for everyone on this PC, actions on the PC only.
  let lastWriteAt: number | null = null;
  const blockers = () => updateBlockers(store.db, clock.now(), lastWriteAt);
  local.get('/hub/update', (c) => {
    c.header('cache-control', 'no-store');
    const s = o.updates?.status() ?? {
      current: o.appVersion ?? APP_VERSION, stage: 'disabled' as const, message: 'Updates are managed by the TableOS Windows app.', available: null,
      progress: null, lastCheckAt: null, notes: [], showNotesFor: null, rolledBack: null,
    };
    return c.json({ ...s, blockers: s.stage === 'waiting' || s.stage === 'not_yet' || s.stage === 'up_to_date' || s.stage === 'idle' ? blockers() : [] });
  });
  local.post('/hub/update/check', async (c) => {
    if (c.req.header('x-tableos-local-key') !== localKey) throw new AppError(403, 'local_only', 'Updates are managed on the billing PC.');
    if (!o.updates) throw new AppError(409, 'no_updater', 'Updates are managed by the TableOS Windows app.');
    await o.updates.checkNow();
    return c.json({ message: 'Checked for updates.' });
  });
  local.post('/hub/update/notes-seen', (c) => {
    if (c.req.header('x-tableos-local-key') !== localKey) throw new AppError(403, 'local_only', 'Updates are managed on the billing PC.');
    o.updates?.notesSeen();
    return c.json({ message: 'OK' });
  });

  const app = buildApp({ mode: 'hub', clock, extraRoutes: local, webDir: o.webDir, testClock: false });
  const handler = getRequestListener((req) => {
    // Any change counts as billing activity: an update waits for a quiet spell.
    if (req.method !== 'GET' && req.method !== 'HEAD' && !new URL(req.url).pathname.startsWith('/api/hub/update')) lastWriteAt = clock.now().getTime();
    return runInHub(ctx, () => app.fetch(req));
  });
  const port = o.port ?? Number(process.env.HUB_PORT ?? HUB_PORT);
  let running: Running | null = await listen(handler, port, o.host);
  const url = `http://127.0.0.1:${running.port}`;

  async function backup() {
    await backupNow(store.db, o.dataDir);
  }
  async function restore(name: string) {
    if (!listBackups(o.dataDir).includes(name)) throw new AppError(404, 'no_backup', 'That backup does not exist. Reload the list and choose another backup.');
    await sync.idle();
    await store.drain();
    store.db.close();
    const file = dbFile(o.dataDir);
    for (const f of [`${file}-wal`, `${file}-shm`]) if (existsSync(f)) unlinkSync(f);
    copyFileSync(path.join(o.dataDir, 'backups', name), file);
    store.db = openStore(o.dataDir);
    // Billing waits for one sync so invoice numbers continue after the cloud's.
    setMeta(store.db, 'needs_resync', '1');
  }

  // The clock's high-water mark, so winding the PC clock back cannot stretch the entitlement snapshot.
  const tick = () => void store.tx(async () => noteClock(store.db, clock.now())).catch(() => {});
  tick();
  const timers = [
    setInterval(() => void sync.sync(), o.syncIntervalMs ?? SYNC_EVERY_MS),
    setInterval(tick, CLOCK_TICK_MS),
    setInterval(() => void backup().catch(() => {}), BACKUP_EVERY_MS),
  ];
  timers.forEach((t) => t.unref());
  await backup().catch(() => {});
  void sync.sync();

  let stopped = false;
  async function shutdown(hard: boolean) {
    if (stopped) return;
    stopped = true;
    timers.forEach(clearInterval);
    const r = running;
    running = null;
    r?.server.closeAllConnections?.();
    await r?.close().catch(() => {});
    if (hard) return; // power loss: no checkpoint, no backup, the handle is simply abandoned
    await store.tx(async () => noteClock(store.db, clock.now())).catch(() => {});
    await store.drain().catch(() => {});
    await backup().catch(() => {});
    store.db.close();
  }

  return {
    url,
    port: running.port,
    dataDir: o.dataDir,
    localKey,
    get pairingCode() {
      return pairingCode();
    },
    address: lanAddress(running.port),
    stop: () => shutdown(false),
    kill: () => shutdown(true),
    sync: () => sync.sync(),
    syncStatus: async () => sync.status(),
    listBackups: () => listBackups(o.dataDir),
    backupNow: backup,
    restoreBackup: restore,
    resendLastBatch: () => sync.resendLastBatch(),
    updateBlockers: blockers,
    rolloutUpTo: () => rolloutUpTo(store.db),
  };
}
