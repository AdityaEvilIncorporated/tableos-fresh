import type { SqliteStore } from '../db/sqlite-adapter.ts';
import type { Snapshot, SyncChange } from '../db/sync-tables.ts';
import { REPLACED } from '../services/sync.ts';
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

export async function cloudFetch<T>(serverUrl: string, path: string, init: RequestInit & { token?: string } = {}): Promise<T> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  const res = await fetch(new URL(path, serverUrl), { ...init, headers, signal: AbortSignal.timeout(20_000) });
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

  constructor(private store: SqliteStore) {}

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
    if (getMeta(this.db, 'replaced')) return;
    const server = getMeta(this.db, 'server_url');
    const token = getMeta(this.db, 'token');
    if (!server || !token) return;
    try {
      await this.push(server, token);
      if (getMeta(this.db, 'needs_resync')) {
        // After a restore from backup: take back everything the cloud already has, counters included.
        const snap = await cloudFetch<Snapshot>(server, '/api/hub/snapshot', { token });
        await this.store.tx(async () => {
          applySnapshot(this.db, snap);
          setMeta(this.db, 'needs_resync', null);
        });
      }
      const version = getMeta(this.db, 'catalog_version') ?? '';
      const pull = await cloudFetch<Pull>(server, `/api/sync/pull?version=${encodeURIComponent(version)}`, { token });
      await this.store.tx(async () => applyPull(this.db, pull));
      if (await this.checkEpoch(pull)) await this.push(server, token);
      this.offline = false;
      this.lastError = null;
      setMeta(this.db, 'last_sync_at', new Date().toISOString());
    } catch (e) {
      if (e instanceof CloudError) {
        this.offline = false;
        this.lastError = e.message;
        if (e.code === 'hub_replaced') setMeta(this.db, 'replaced', '1');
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

  /** Test support: send the last pushed batch again (the cloud must ignore it). */
  async resendLastBatch() {
    const server = getMeta(this.db, 'server_url');
    const token = getMeta(this.db, 'token');
    if (!server || !token || !this.lastBatch.length) return;
    await cloudFetch(server, '/api/sync/push', { method: 'POST', token, body: JSON.stringify({ changes: this.lastBatch }) });
  }
}
