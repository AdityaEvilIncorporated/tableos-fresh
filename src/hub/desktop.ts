import { existsSync } from 'node:fs';
import path from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { listen, type Running } from '../server/index.ts';
import { createHub, HUB_PORT, type Hub, type UpdatesBridge } from './hub.ts';
import { CloudError } from './sync-client.ts';
import { getMeta } from './store.ts';
import { migrateSqlite, openSqlite } from '../db/sqlite.ts';

/** Build-time default for the first-run screen (TABLEOS_DEFAULT_SERVER_URL; the installer bakes it into config.json). */
export const defaultServerUrl = () => process.env.TABLEOS_DEFAULT_SERVER_URL ?? '';

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** The first-run screen: server address, owner email and password, then Connect or Restore. Self-contained HTML. */
export function setupPage(serverUrl: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Set up TableOS</title>
<style>
body{font-family:system-ui,'Segoe UI',sans-serif;background:#f6f7f9;color:#1d2433;margin:0;display:grid;place-items:center;min-height:100vh}
form{background:#fff;border:1px solid #dde1e8;border-radius:12px;padding:28px;width:min(420px,92vw);display:grid;gap:14px}
h1{margin:0;font-size:22px}label{display:grid;gap:6px;font-weight:600;font-size:14px}
input{font:inherit;padding:10px 12px;border:1px solid #c5cbd6;border-radius:8px}
.row{display:flex;gap:10px;flex-wrap:wrap}button{font:inherit;font-weight:600;padding:11px 14px;border-radius:8px;border:1px solid #1f5fbf;cursor:pointer}
.primary{background:#1f5fbf;color:#fff}.secondary{background:#fff;color:#1f5fbf}
#msg{color:#b3261e;min-height:1.2em;margin:0}p.note{color:#5b6475;font-size:13px;margin:0}
</style></head><body>
<form id="f" novalidate>
<h1>Set up TableOS on this PC</h1>
<p class="note">Sign in with the restaurant owner account. After this the app works without internet.</p>
<label>Server address<input name="serverUrl" value="${esc(serverUrl)}" placeholder="https://your-tableos-server" required></label>
<label>Owner email<input name="email" type="email" autocomplete="username" required></label>
<label>Password<input name="password" type="password" autocomplete="current-password" required></label>
<label>Outlet code (only if you run several outlets)<input name="outletCode" autocomplete="off" maxlength="4" placeholder="For example SRK2"></label>
<p id="msg" role="alert"></p>
<div class="row">
<button class="primary" type="submit" data-mode="connect">Connect this PC</button>
<button class="secondary" type="submit" data-mode="restore">Restore this outlet on this PC</button>
</div>
</form>
<script>
const f=document.getElementById('f'),msg=document.getElementById('msg');
f.addEventListener('submit',async(e)=>{e.preventDefault();msg.textContent='Connecting…';
const d=Object.fromEntries(new FormData(f));d.mode=e.submitter.dataset.mode;
try{const r=await fetch('/api/hub/setup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(d)});
const b=await r.json().catch(()=>({}));if(!r.ok){msg.textContent=(b.error&&b.error.message)||'Could not connect. Try again.';return;}
msg.textContent='';setTimeout(()=>location.replace('/tables'),400);}catch{msg.textContent='Could not reach this PC\\'s TableOS service. Restart the app.';}});
</script></body></html>`;
}

export interface DesktopHub {
  /** The running hub, once set up. */
  hub(): Hub | null;
  url: string;
  localKey: string;
  stop(): Promise<void>;
}

/**
 * What the Windows app runs: the hub when this PC is set up, otherwise the first-run screen
 * on the same port until Connect or Restore succeeds.
 */
export async function startDesktopHub(o: { dataDir: string; localKey: string; port?: number; webDir?: string; appVersion?: string; updates?: UpdatesBridge }): Promise<DesktopHub> {
  const port = o.port ?? Number(process.env.HUB_PORT ?? HUB_PORT);
  const file = path.join(o.dataDir, 'tableos.db');
  let setUp = false;
  if (existsSync(file)) {
    const db = openSqlite(file);
    migrateSqlite(db);
    setUp = Boolean(getMeta(db, 'token'));
    db.close();
  }
  let hub: Hub | null = null;
  if (setUp) hub = await createHub({ dataDir: o.dataDir, mode: 'existing', localKey: o.localKey, port, webDir: o.webDir, appVersion: o.appVersion, updates: o.updates });

  let setupServer: Running | null = null;
  if (!hub) {
    const app = new Hono();
    app.get('/', (c) => c.html(setupPage(defaultServerUrl())));
    app.post('/api/hub/setup', async (c) => {
      if (c.req.header('x-tableos-local-key') !== o.localKey) return c.json({ error: { code: 'local_only', message: 'Set up TableOS on the billing PC itself.' } }, 403);
      const b = (await c.req.json().catch(() => ({}))) as Record<string, string>;
      const mode = b.mode === 'restore' ? 'restore' : 'connect';
      try {
        // Free the port, then start the real hub on it.
        const s = setupServer;
        setupServer = null;
        // Stop listening now; this request's own connection finishes on its own.
        s?.server.close();
        hub = await createHub({ dataDir: o.dataDir, mode, serverUrl: b.serverUrl, email: b.email, password: b.password, outletCode: b.outletCode, localKey: o.localKey, port, webDir: o.webDir, appVersion: o.appVersion, updates: o.updates });
        return c.json({ message: mode === 'connect' ? 'This PC is connected.' : 'This outlet is restored on this PC.' });
      } catch (e) {
        setupServer ??= await listen(getRequestListener(app.fetch), port);
        const message = e instanceof CloudError || e instanceof Error ? e.message : 'Could not connect. Try again.';
        const offline = e instanceof TypeError || /fetch failed|ECONNREFUSED|ENOTFOUND/i.test(message);
        return c.json({ error: { code: 'setup_failed', message: offline ? 'Could not reach the TableOS server. Check the internet and the server address.' : message } }, 400);
      }
    });
    app.get('*', (c) => c.redirect('/'));
    setupServer = await listen(getRequestListener(app.fetch), port);
  }
  return {
    hub: () => hub,
    get url() {
      return hub ? hub.url : `http://127.0.0.1:${setupServer?.port ?? port}`;
    },
    localKey: o.localKey,
    async stop() {
      await setupServer?.close();
      await hub?.stop();
    },
  };
}
