import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, session, shell } from 'electron';
import { startDesktopHub, type DesktopHub } from '../hub/desktop.ts';
import { HubUpdater, type UpdaterConfig } from './updater.ts';

/**
 * TableOS for Windows: runs the outlet hub on port 8787 and shows it in a window.
 * The window's requests carry the local key, so the billing PC needs no pairing; phones on the
 * Wi-Fi open http://<this PC>:8787 and pair with the code shown in the status bar.
 * It also updates itself (src/desktop/updater.ts): signed, staged, only when the outlet is quiet, with rollback.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '../web');
let running: DesktopHub | null = null;
let updater: HubUpdater | null = null;

if (!app.requestSingleInstanceLock()) app.quit();

/** config.json is baked in by the installer build: the live server address and the update settings. */
function readConfig(): UpdaterConfig & { serverUrl?: string } {
  try {
    return JSON.parse(readFileSync(path.join(here, 'config.json'), 'utf8')) as UpdaterConfig & { serverUrl?: string };
  } catch {
    return {};
  }
}

async function start() {
  const cfg = readConfig();
  if (cfg.serverUrl && !process.env.TABLEOS_DEFAULT_SERVER_URL) process.env.TABLEOS_DEFAULT_SERVER_URL = cfg.serverUrl;
  const localKey = randomBytes(24).toString('base64url');
  const dataDir = path.join(app.getPath('userData'), 'data');
  const u = new HubUpdater({
    version: app.getVersion(),
    userData: app.getPath('userData'),
    dataDir,
    config: cfg,
    hub: () => running?.hub() ?? null,
    stopHub: async () => {
      const r = running;
      running = null;
      await r?.stop();
    },
    exit: () => app.exit(0),
  });
  updater = u;
  const boot = u.boot();
  if (boot.kind === 'rollback' && (await u.rollback(boot.reason))) return;
  try {
    if (cfg.drillFailStart) throw new Error('This build is made to fail at start (update rollback drill).');
    running = await startDesktopHub({ dataDir, localKey, webDir, appVersion: app.getVersion(), updates: u });
  } catch (e) {
    // A new version that cannot start goes back to the one before it.
    if (boot.kind === 'verify' && (await u.rollback(`Version ${app.getVersion()} could not start: ${e instanceof Error ? e.message : String(e)}`))) return;
    dialog.showErrorBox('TableOS could not start', `${e instanceof Error ? e.message : String(e)}\n\nIf another copy of TableOS is open, close it and try again.`);
    app.quit();
    return;
  }
  const origin = running.url;
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: [`${origin}/*`] }, (details, cb) => {
    cb({ requestHeaders: { ...details.requestHeaders, 'x-tableos-local-key': localKey } });
  });
  const win = new BrowserWindow({
    width: 1366,
    height: 800,
    minWidth: 1024,
    minHeight: 640,
    title: 'TableOS',
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  // Links to anything but the local app (for example the QR page's public address) open in the browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith(origin)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  // After an update, the release notes come first. The first-run screen has no notes page.
  const notes = running.hub() && u.status().showNotesFor;
  await win.loadURL(`${origin}${notes ? '/whats-new' : '/tables'}`);
  u.started(boot);
  u.start();
}

app.on('second-instance', () => BrowserWindow.getAllWindows()[0]?.focus());
app.whenReady().then(start);
app.on('window-all-closed', () => app.quit());
app.on('before-quit', (e) => {
  updater?.stop();
  if (!running) return;
  // Close cleanly: finish writes and take the closing backup.
  e.preventDefault();
  const r = running;
  running = null;
  void r.stop().finally(() => app.exit(0));
});
