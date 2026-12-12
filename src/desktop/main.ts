import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, session, shell } from 'electron';
import { startDesktopHub, type DesktopHub } from '../hub/desktop.ts';

/**
 * TableOS for Windows: runs the outlet hub on port 8787 and shows it in a window.
 * The window's requests carry the local key, so the billing PC needs no pairing; phones on the
 * Wi-Fi open http://<this PC>:8787 and pair with the code shown in the status bar.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '../web');
let running: DesktopHub | null = null;

if (!app.requestSingleInstanceLock()) app.quit();

async function start() {
  // The installer can bake in the live server address for the first-run screen.
  try {
    const cfg = JSON.parse(readFileSync(path.join(here, 'config.json'), 'utf8')) as { serverUrl?: string };
    if (cfg.serverUrl && !process.env.TABLEOS_DEFAULT_SERVER_URL) process.env.TABLEOS_DEFAULT_SERVER_URL = cfg.serverUrl;
  } catch {
    /* no baked-in address */
  }
  const localKey = randomBytes(24).toString('base64url');
  const dataDir = path.join(app.getPath('userData'), 'data');
  try {
    running = await startDesktopHub({ dataDir, localKey, webDir });
  } catch (e) {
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
  await win.loadURL(`${origin}/tables`);
}

app.on('second-instance', () => BrowserWindow.getAllWindows()[0]?.focus());
app.whenReady().then(start);
app.on('window-all-closed', () => app.quit());
app.on('before-quit', (e) => {
  if (!running) return;
  // Close cleanly: finish writes and take the closing backup.
  e.preventDefault();
  const r = running;
  running = null;
  void r.stop().finally(() => app.exit(0));
});
