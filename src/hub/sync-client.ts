import { statSync } from 'node:fs';
import path from 'node:path';
import type { SqliteStore } from '../db/sqlite-adapter.ts';
import type { Snapshot, SyncChange } from '../db/sync-tables.ts';
import { REPLACED } from '../services/sync.ts';
import { backupDir, listBackups } from './backups.ts';
import { storeEntitlements } from './entitlements.ts';
import { applyPull, applySnapshot, getMeta, setMeta, type Pull } from './store.ts';

export const BATCH = 500;
export const ALL_SYNCED = 'All changes synced';
export const offlineText = (n: number) => `Offline. ${n} change${n === 1 ? '' : 's'} will sync when the internet is back.`;
export const syncingText = (n: number) => `Syncing ${n} change${n === 1 ? '' : 's'}…`;

/** A refusal from the cloud (as opposed to no internet). */
export class CloudError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export async function cloudFetch<T>(serverUrl: string, urlPath: string, init: RequestInit & { token?: string; extraHeaders?: Record<string, string> } = {}): Promise<T> {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...init.extraHeaders };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  const { extraHeaders: _x, token: _t, ...rest } = init;
  const res = await fetch(new URL(urlPath, serverUrl), { ...rest, headers, signal: AbortSignal.timeout(20_000) });
  const body = (await res.json().catch(() => ({}))) as T & { error?: { code?: string; message?: string } };
  if (!res.ok) throw new CloudError(res.status, body.error?.code ?? 'error', body.error?.message ?? `The TableOS server answered ${res.status}.`);
  return body;
}

/** Pushes queued changes, then pulls the cloud's, at most one run at a time. */
export class SyncClient {
  private running: Promise<void> | null = null;
  private next: Promise<void> | null = null;
  private offline = false;
  private lastBatch: SyncChange[] = [];
  lastError: string | null = null;

  constructor(private store: SqliteStore, private opts: { appVersion?: string; dataDir?: string; now?: () => Date } = {}) {}

  private now() {
    return this.opts.now?.() ?? new Date();
  }

  /** What this PC tells the cloud about itself on each pull, for the admin hub view (C6). */
  hubStatus() {
    const oldest = this.db.prepare('SELECT min(created_at) AS t FROM sync_queue WHERE pushed_at IS NULL').get() as { t: string | null };
    const pages = this.db.prepare('PRAGMA page_count').pluck().get() as number;
    const size = this.db.prepare('PRAGMA page_size').pluck().get() as number;
    let lastBackupAt: string | null = null;
    if (this.opts.dataDir) {
      const last = listBackups(this.opts.dataDir).at(-1);
      if (last) lastBackupAt = statSync(path.join(backupDir(this.opts.dataDir), last)).mtime.toISOString();
    }
    return {
      appVersion: this.opts.appVersion ?? '',
      queueSize: this.pending(),
      oldestUnsyncedAt: oldest.t,
      sqliteBytes: pages * size,
      lastBackupAt,
      lastError: this.lastError,
    };
  }

  private get db() {
    return this.store.db;
  }

  pending(): number {
    return (this.db.prepare('SELECT count(*) AS n FROM sync_queue WHERE pushed_at IS NULL').get() as { n: number }).n;
  }

  status(): string {
    if (getMeta(this.db, 'replaced')) return REPLACED;
    const n = this.pending();
    if (this.offline) return n ? offlineText(n) : ALL_SYNCED;
    return n ? syncingText(n) : ALL_SYNCED;
  }

  get isOffline() {
    return this.offline;
  }

  /** Resolves when no sync is running. */
  idle(): Promise<void> {
    return (this.next ?? this.running ?? Promise.resolve()).catch(() => undefined);
  }

  /** Start a sync, or queue one more after the one in progress (so a caller always gets a full run). */
  sync(): Promise<void> {
    if (!this.running) {
      this.running = this.run().finally(() => {
        this.running = null;
      });
      return this.running;
    }
    this.next ??= this.running.then(() => {
      this.next = null;
      return this.sync();
    });
    return this.next;
  }

  private async run() {
    const server = getMeta(this.db, 'server_url');
    const token = getMeta(this.db, 'token');
    if (!server || !token) return;
    if (getMeta(this.db, 'replaced')) {
      await this.handOver(server, token).catch(() => undefined);
      return;
    }
    try {
      await this.push(server, token);
      if (getMeta(this.db, 'needs_resync')) {
        // After a restore from backup: take back everything the cloud already has, counters included.
        const snap = await cloudFetch<Snapshot>(server, '/api/hub/snapshot', { token });
        await this.store.tx(async () => {
          applySnapshot(this.db, snap);
          storeEntitlements(this.db, snap.entitlements, this.now());
          setMeta(this.db, 'needs_resync', null);
        });
      }
      const version = getMeta(this.db, 'catalog_version') ?? '';
      const pull = await cloudFetch<Pull>(server, `/api/sync/pull?version=${encodeURIComponent(version)}`, {
        token,
        extraHeaders: { 'x-tableos-hub-status': JSON.stringify(this.hubStatus()) },
      });
      await this.store.tx(async () => {
        applyPull(this.db, pull);
        storeEntitlements(this.db, pull.entitlements, this.now());
      });
      if (await this.checkEpoch(pull)) await this.push(server, token);
      this.offline = false;
      this.lastError = null;
      setMeta(this.db, 'last_sync_at', this.now().toISOString());
    } catch (e) {
      if (e instanceof CloudError) {
        this.offline = false;
        this.lastError = e.message;
        if (e.code === 'hub_replaced') {
          setMeta(this.db, 'replaced', '1');
          await this.handOver(server, token).catch(() => undefined);
        }
        return;
      }
      this.offline = true;
      this.lastError = e instanceof Error ? e.message : String(e);
    }
  }

  /**
   * The cloud raises the outlet's sync epoch after it was restored to an earlier time. Mark every change pushed since
   * an hour before the restore point as not pushed, so they go up again; the cloud ignores the ones it still has.
   * Returns true when changes were queued again.
   */
  private async checkEpoch(pull: { outlet: Record<string, unknown> }): Promise<boolean> {
    const epoch = Number(pull.outlet.sync_epoch ?? 0);
    const known = getMeta(this.db, 'sync_epoch');
    if (known !== null && epoch <= Number(known)) return false;
    return this.store.tx(async () => {
      let n = 0;
      if (known !== null) {
        const since = pull.outlet.sync_epoch_since ? new Date(String(pull.outlet.sync_epoch_since)).getTime() - 3600_000 : 0;
        n = this.db.prepare('UPDATE sync_queue SET pushed_at = NULL WHERE pushed_at IS NOT NULL AND pushed_at >= ?').run(new Date(since).toISOString()).changes;
      }
      setMeta(this.db, 'sync_epoch', String(epoch));
      return n > 0;
    });
  }

  private async push(server: string, token: string) {
    for (;;) {
      // Read and mark inside the write queue, so a transaction still in progress is never sent.
      const rows = await this.store.tx(async () =>
        this.db
          .prepare('SELECT seq, change_id, entity, entity_id, op, row_json FROM sync_queue WHERE pushed_at IS NULL ORDER BY seq LIMIT ?')
          .all(BATCH) as { seq: number; change_id: string; entity: string; entity_id: string; op: SyncChange['op']; row_json: string }[],
      );
      if (!rows.length) return;
      const changes = rows.map((r) => ({ changeId: r.change_id, entity: r.entity, entityId: r.entity_id, op: r.op, row: JSON.parse(r.row_json) }));
      await cloudFetch(server, '/api/sync/push', { method: 'POST', token, body: JSON.stringify({ changes }) });
      this.lastBatch = changes;
      const last = rows[rows.length - 1].seq;
      await this.store.tx(async () => {
        this.db.prepare('UPDATE sync_queue SET pushed_at = ? WHERE seq <= ? AND pushed_at IS NULL').run(new Date().toISOString(), last);
      });
    }
  }

  /**
   * This PC was replaced. Changes it never sent cannot be applied any more (the new PC owns the outlet and its
   * invoice numbers), so hand them to the cloud as conflict reports for support. They stay on this PC too.
   */
  async handOver(server: string, token: string) {
    for (;;) {
      const after = Number(getMeta(this.db, 'orphans_sent') ?? 0);
      const rows = this.db
        .prepare('SELECT seq, change_id, entity, entity_id, op, row_json FROM sync_queue WHERE pushed_at IS NULL AND seq > ? ORDER BY seq LIMIT ?')
        .all(after, BATCH) as { seq: number; change_id: string; entity: string; entity_id: string; op: SyncChange['op']; row_json: string }[];
      if (!rows.length) return;
      const changes = rows.map((r) => ({ changeId: r.change_id, entity: r.entity, entityId: r.entity_id, op: r.op, row: JSON.parse(r.row_json) }));
      await cloudFetch(server, '/api/sync/orphaned', { method: 'POST', token, body: JSON.stringify({ changes }) });
      setMeta(this.db, 'orphans_sent', String(rows[rows.length - 1].seq));
    }
  }

  /** Test support: send the last pushed batch again (the cloud must ignore it). */
  async resendLastBatch() {
    const server = getMeta(this.db, 'server_url');
    const token = getMeta(this.db, 'token');
    if (!server || !token || !this.lastBatch.length) return;
    await cloudFetch(server, '/api/sync/push', { method: 'POST', token, body: JSON.stringify({ changes: this.lastBatch }) });
  }
}
