/**
 * Minimal Cloud SQL Admin and Cloud Storage client for the backup jobs that run in Cloud Run.
 * Authenticates with the job's service account through the metadata server; no keys are stored.
 */
export type Fetch = typeof fetch;

export interface CloudSqlConfig {
  project: string;
  instance: string;
  fetch?: Fetch;
  /** Poll interval for long operations (ms). */
  pollMs?: number;
  /** Give up waiting for one operation after this long (ms). */
  timeoutMs?: number;
}

const API = 'https://sqladmin.googleapis.com/v1';
const TOKEN_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';

export function cloudSql(cfg: CloudSqlConfig) {
  const f = cfg.fetch ?? fetch;
  let token: { value: string; until: number } | undefined;
  async function auth() {
    if (token && token.until > Date.now() + 60_000) return token.value;
    const r = await f(TOKEN_URL, { headers: { 'Metadata-Flavor': 'Google' } });
    if (!r.ok) throw new Error(`Could not get an access token from the metadata server (${r.status}). Run this inside Cloud Run.`);
    const j = (await r.json()) as { access_token: string; expires_in: number };
    token = { value: j.access_token, until: Date.now() + j.expires_in * 1000 };
    return token.value;
  }
  async function call<T = any>(method: string, url: string, body?: unknown): Promise<T> {
    const r = await f(url, {
      method,
      headers: { authorization: `Bearer ${await auth()}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`${method} ${url.replace(API, '')} failed (${r.status}): ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : {}) as T;
  }
  const inst = (name = cfg.instance) => `${API}/projects/${cfg.project}/instances/${name}`;
  async function wait(op: { name: string }) {
    const until = Date.now() + (cfg.timeoutMs ?? 3 * 3600_000);
    for (;;) {
      const o = await call<{ status: string; error?: { errors?: { message: string }[] } }>('GET', `${API}/projects/${cfg.project}/operations/${op.name}`);
      if (o.status === 'DONE') {
        if (o.error) throw new Error(o.error.errors?.map((e) => e.message).join('; ') || 'Operation failed.');
        return o;
      }
      if (Date.now() > until) throw new Error(`Operation ${op.name} did not finish in time.`);
      await new Promise((res) => setTimeout(res, cfg.pollMs ?? 5000));
    }
  }
  return {
    async instance(name?: string) {
      return call<{
        state: string;
        settings: { backupConfiguration?: { enabled?: boolean; pointInTimeRecoveryEnabled?: boolean; transactionLogRetentionDays?: number; backupRetentionSettings?: { retainedBackups?: number } } };
      }>('GET', inst(name));
    },
    async latestBackup() {
      const r = await call<{ items?: { id: string; status: string; endTime?: string; startTime?: string; type?: string }[] }>('GET', `${inst()}/backupRuns?maxResults=5`);
      return r.items?.find((b) => b.status === 'SUCCESSFUL') ?? null;
    },
    async exportSql(uri: string, database: string, instance?: string) {
      await wait(await call('POST', `${inst(instance)}/export`, { exportContext: { fileType: 'SQL', uri, databases: [database] } }));
    },
    async importSql(uri: string, database: string, instance?: string) {
      await wait(await call('POST', `${inst(instance)}/import`, { importContext: { fileType: 'SQL', uri, database } }));
    },
    async createDatabase(name: string, instance?: string) {
      await wait(await call('POST', `${inst(instance)}/databases`, { name }));
    },
    async deleteDatabase(name: string, instance?: string) {
      await wait(await call('DELETE', `${inst(instance)}/databases/${name}`));
    },
    async clone(destination: string, pointInTime?: string) {
      await wait(await call('POST', `${inst()}/clone`, { cloneContext: { destinationInstanceName: destination, ...(pointInTime ? { pointInTime } : {}) } }));
    },
    async deleteInstance(name: string) {
      if (name === cfg.instance) throw new Error('Refusing to delete the production instance.');
      await wait(await call('DELETE', inst(name)));
    },
    async objectSize(uri: string): Promise<number> {
      const m = /^gs:\/\/([^/]+)\/(.+)$/.exec(uri);
      if (!m) throw new Error(`Not a gs:// address: ${uri}`);
      const o = await call<{ size: string }>('GET', `https://storage.googleapis.com/storage/v1/b/${m[1]}/o/${encodeURIComponent(m[2])}`);
      return Number(o.size);
    },
  };
}
export type CloudSql = ReturnType<typeof cloudSql>;
