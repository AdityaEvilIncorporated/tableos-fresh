import { spawn } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import electronUpdater, { type UpdateInfo } from 'electron-updater';
import { checkInstaller } from '../core/update-signing.ts';
import type { Hub, UpdatesBridge } from '../hub/hub.ts';
import { rolloutAllows } from '../hub/updates.ts';
import { notesText, type UpdateStage, type UpdateStatusView } from '../shared/updates.ts';
import { compareVersions } from '../shared/versions.ts';
import {
  markHealthy, markInstalling, markRollingBack, mayOffer, onBoot, readState, writeState, type BootAction, type UpdateState,
} from './update-state.ts';

/**
 * The Windows app's auto-updater (Wave 0 task 0.6). electron-updater finds and downloads new versions from GitHub
 * Releases (or the feed in config.json, used by the Windows CI drill). Before anything installs:
 *   - the installer's Ed25519 signature must check out under the key this build carries (tools/updates/sign-update.ts);
 *   - the staged rollout in the signed feature snapshot must cover this restaurant;
 *   - the outlet must be quiet: no open shift, no unsent print jobs, no open orders, no billing for 15 minutes;
 *   - a signed copy of the current version's installer must be on disk, for a rollback.
 * If the new version then fails to start, the old one is reinstalled and the outlet data copy put back.
 */

const { autoUpdater } = electronUpdater;

export const DEFAULT_REPO = 'AdityaEvilIncorporated/tableos-fresh';
export const installerName = (version: string) => `TableOS-Setup-${version}.exe`;

export interface UpdaterConfig {
  /** Base64url Ed25519 public key of the update signing key; no key means no updates. */
  updatePublicKey?: string;
  /** A generic update feed (folder with latest.yml, installers and .sig files) instead of GitHub Releases. */
  updateUrl?: string;
  updateRepo?: string;
  updateCheckDelayMs?: number;
  updateCheckEveryMs?: number;
  /** How long a new version must stay up before the update counts as done. */
  updateHealthyMs?: number;
  /** Wait before running the old installer, so the installer that just ran has finished (default 10 s). */
  updateRollbackDelayMs?: number;
  /** Drill only: this build fails to start (proves the rollback in Windows CI). */
  drillFailStart?: boolean;
}

export interface UpdaterDeps {
  version: string;
  userData: string;
  dataDir: string;
  config: UpdaterConfig;
  /** The running hub, when this PC is set up. */
  hub: () => Hub | null;
  /** Stop the hub cleanly (closing backup) before the installer runs. */
  stopHub: () => Promise<void>;
  /** Leave at once (after the old installer was started). */
  exit: () => void;
}

const MINUTE = 60_000;

export class HubUpdater implements UpdatesBridge {
  readonly dir: string;
  private state: UpdateState;
  private stage: UpdateStage = 'idle';
  private message = '';
  private available: string | null = null;
  private progress: number | null = null;
  private lastCheckAt: string | null = null;
  private ready: { version: string; file: string; notes: string } | null = null;
  private busy = false;
  private timers: NodeJS.Timeout[] = [];

  constructor(private d: UpdaterDeps) {
    this.dir = path.join(d.userData, 'updates');
    mkdirSync(this.dir, { recursive: true });
    this.state = readState(this.dir);
    if (!d.config.updatePublicKey) {
      this.stage = 'disabled';
      this.message = 'This copy of TableOS was built without an update key, so it does not update itself.';
    }
  }

  private log(m: string) {
    try {
      appendFileSync(path.join(this.dir, 'updater.log'), `${new Date().toISOString()} ${m}\n`);
    } catch {
      /* logging never stops an update */
    }
  }

  private save(s: UpdateState) {
    this.state = s;
    writeState(this.dir, s);
  }

  private set(stage: UpdateStage, message: string) {
    this.stage = stage;
    this.message = message;
    this.log(`${stage}: ${message}`);
    // The CI drill reads this file to follow an update without a window.
    try {
      writeFileSync(path.join(this.dir, 'status.json'), JSON.stringify({ ...this.status(), phase: this.state.phase }, null, 2));
    } catch {
      /* status file is informational */
    }
  }

  /** Call first thing at start: what an update in progress means for this start. */
  boot(): BootAction {
    const { state, action } = onBoot(this.state, this.d.version, new Date());
    this.save(state);
    this.log(`boot ${this.d.version}: ${action.kind}${action.kind === 'rollback' ? ` (${action.reason})` : ''}`);
    return action;
  }

  /** The new version is up (hub and window): count it healthy after it stays up a while. */
  started(action: BootAction) {
    if (action.kind !== 'verify') return;
    const t = setTimeout(() => {
      this.save(markHealthy(this.state, this.d.version));
      this.cleanUp();
      this.set('up_to_date', `Updated to ${this.d.version}.`);
    }, this.d.config.updateHealthyMs ?? 2 * MINUTE);
    this.timers.push(t);
  }

  /** The new version could not start: reinstall the previous one and put the data copy back. */
  async rollback(reason: string): Promise<boolean> {
    const s = this.state;
    if (!s.rollbackInstaller || !existsSync(s.rollbackInstaller)) {
      this.log(`rollback impossible: no installer for ${s.from} (${reason})`);
      return false;
    }
    this.save(markRollingBack(s, reason, new Date()));
    if (s.preUpdateDb && existsSync(s.preUpdateDb)) {
      const db = path.join(this.d.dataDir, 'tableos.db');
      for (const f of [`${db}-wal`, `${db}-shm`]) if (existsSync(f)) unlinkSync(f);
      copyFileSync(s.preUpdateDb, db);
    }
    this.log(`rolling back ${s.to} -> ${s.from}: ${reason}`);
    // The new version's installer started this app as its last step and may still be closing: running the old
    // installer at the same moment makes it give up.
    await new Promise((r) => setTimeout(r, this.d.config.updateRollbackDelayMs ?? 10_000));
    const child = spawn(s.rollbackInstaller, ['--updated', '/S', '--force-run'], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', (e) => this.log(`rollback installer failed to start: ${e.message}`));
    child.unref();
    this.log(`rollback installer started (pid ${child.pid ?? 'none'})`);
    await new Promise((r) => setTimeout(r, 1000));
    this.d.exit();
    return true;
  }

  private cleanUp() {
    for (const f of ['pre-update.db']) rmSync(path.join(this.dir, f), { force: true });
    const keep = installerName(this.d.version);
    const rb = path.join(this.dir, 'rollback');
    if (existsSync(rb)) for (const f of readdirSync(rb)) if (!f.startsWith(keep)) rmSync(path.join(rb, f), { force: true });
  }

  /** Start checking: once shortly after start, then every few hours; try a waiting install every minute. */
  start() {
    if (this.stage === 'disabled') return;
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.allowDowngrade = false;
    autoUpdater.logger = { info: (m: unknown) => this.log(String(m)), warn: (m: unknown) => this.log(`warn ${String(m)}`), error: (m: unknown) => this.log(`error ${String(m)}`), debug: () => {} };
    if (this.d.config.updateUrl) autoUpdater.setFeedURL({ provider: 'generic', url: this.d.config.updateUrl });
    autoUpdater.on('download-progress', (p: { percent: number }) => {
      this.progress = Math.round(p.percent);
    });
    const first = setTimeout(() => void this.check(), this.d.config.updateCheckDelayMs ?? 2 * MINUTE);
    const every = setInterval(() => void this.check(), this.d.config.updateCheckEveryMs ?? 4 * 60 * MINUTE);
    const install = setInterval(() => void this.tryInstall(), Math.min(MINUTE, this.d.config.updateCheckEveryMs ?? MINUTE));
    this.timers.push(first, every, install);
  }

  stop() {
    this.timers.forEach((t) => clearTimeout(t));
  }

  private base(version: string) {
    if (this.d.config.updateUrl) return this.d.config.updateUrl.replace(/\/+$/, '');
    return `https://github.com/${this.d.config.updateRepo ?? DEFAULT_REPO}/releases/download/v${version}`;
  }

  private async fetchText(url: string) {
    const r = await fetch(url, { redirect: 'follow' });
    if (!r.ok) throw new Error(`${url} answered ${r.status}`);
    return r.text();
  }

  /** Download a file with its signature and check both; returns the local path. */
  private async signedCopy(version: string, dest: string): Promise<string> {
    const name = installerName(version);
    const file = path.join(dest, name);
    const sigText = await this.fetchText(`${this.base(version)}/${name}.sig`);
    if (!existsSync(file)) {
      mkdirSync(dest, { recursive: true });
      const r = await fetch(`${this.base(version)}/${name}`, { redirect: 'follow' });
      if (!r.ok) throw new Error(`The installer of version ${version} could not be downloaded (${r.status}).`);
      writeFileSync(`${file}.part`, Buffer.from(await r.arrayBuffer()));
      copyFileSync(`${file}.part`, file);
      rmSync(`${file}.part`, { force: true });
    }
    const ok = await checkInstaller(file, sigText, this.d.config.updatePublicKey ?? '', { file: name, version });
    if (!ok.ok) {
      rmSync(file, { force: true });
      throw new Error(ok.reason);
    }
    return file;
  }

  async checkNow() {
    await this.check();
    await this.tryInstall();
  }

  private async check() {
    if (this.stage === 'disabled' || this.busy || this.ready) return;
    this.busy = true;
    try {
      this.set('checking', 'Checking for a new version…');
      this.lastCheckAt = new Date().toISOString();
      const r = await autoUpdater.checkForUpdates();
      const info: UpdateInfo | undefined = r?.updateInfo;
      if (!r || !info) return this.set('disabled', 'Updates work only in the installed Windows app.');
      const v = info.version;
      if (compareVersions(v, this.d.version) <= 0) return this.set('up_to_date', `TableOS ${this.d.version} is the latest version.`);
      this.available = v;
      if (!mayOffer(this.state, v)) return this.set('up_to_date', `Version ${v} did not start on this PC before, so it is skipped. A newer version will install when it is ready.`);
      const hub = this.d.hub();
      if (hub && !rolloutAllows(hub.rolloutUpTo(), v)) {
        return this.set('not_yet', `Version ${v} is out. It reaches this restaurant in stages; nothing to do.`);
      }
      this.set('downloading', `Downloading version ${v}…`);
      const paths = await autoUpdater.downloadUpdate();
      const file = paths.find((p) => p.toLowerCase().endsWith('.exe')) ?? paths[0];
      const name = path.basename(info.files?.[0]?.url ?? info.path ?? installerName(v));
      const sigText = await this.fetchText(`${this.base(v)}/${name}.sig`);
      const ok = await checkInstaller(file, sigText, this.d.config.updatePublicKey ?? '', { file: name, version: v });
      if (!ok.ok) return this.set('error', `Version ${v} was not installed: ${ok.reason}`);
      // A signed copy of this version too, so a failed update can come back to it.
      await this.signedCopy(this.d.version, path.join(this.dir, 'rollback'));
      this.ready = { version: v, file, notes: notesText(info.releaseNotes) };
      this.progress = null;
      this.set('waiting', `Version ${v} is ready. It installs by itself when the outlet is quiet.`);
    } catch (e) {
      this.progress = null;
      this.set('error', `Could not check for updates: ${e instanceof Error ? e.message : String(e)}. It tries again later.`);
    } finally {
      this.busy = false;
    }
  }

  private async tryInstall() {
    if (!this.ready || this.busy) return;
    const hub = this.d.hub();
    if (hub && !rolloutAllows(hub.rolloutUpTo(), this.ready.version)) {
      const v = this.ready.version;
      this.ready = null;
      return this.set('not_yet', `Version ${v} is on hold for this restaurant for now; nothing to do.`);
    }
    const blockers = hub ? hub.updateBlockers() : [];
    if (blockers.length) return this.set('waiting', `Version ${this.ready.version} is ready. ${blockers[0]}`);
    this.busy = true;
    const { version, notes } = this.ready;
    try {
      this.set('installing', `Installing version ${version}. TableOS restarts in a minute.`);
      await this.d.stopHub();
      const db = path.join(this.d.dataDir, 'tableos.db');
      let preUpdateDb: string | null = null;
      if (existsSync(db)) {
        preUpdateDb = path.join(this.dir, 'pre-update.db');
        copyFileSync(db, preUpdateDb);
      }
      this.save(markInstalling(this.state, {
        from: this.d.version, to: version, notes, rollbackInstaller: path.join(this.dir, 'rollback', installerName(this.d.version)), preUpdateDb,
      }, new Date()));
      autoUpdater.quitAndInstall(true, true);
    } catch (e) {
      this.busy = false;
      this.set('error', `Version ${version} could not be installed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  notesSeen() {
    if (this.state.showNotesFor) this.save({ ...this.state, showNotesFor: null });
  }

  status(): Omit<UpdateStatusView, 'blockers'> {
    const s = this.state;
    const notes = Object.entries({ ...s.notesByVersion, ...(s.phase === 'starting' && s.to && s.notes ? { [s.to]: s.notes } : {}) })
      .sort(([a], [b]) => compareVersions(b, a))
      .map(([version, text]) => ({ version, text }));
    return {
      current: this.d.version,
      stage: this.stage,
      message: this.message || (this.stage === 'idle' ? 'TableOS checks for a new version a few minutes after it starts.' : ''),
      available: this.available,
      progress: this.stage === 'downloading' ? this.progress : null,
      lastCheckAt: this.lastCheckAt,
      notes,
      showNotesFor: s.phase === 'starting' || s.phase === 'idle' ? (s.showNotesFor ?? null) : null,
      rolledBack: s.phase === 'rolled_back' ? (s.rolledBack ?? null) : null,
    };
  }
}
