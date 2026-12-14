import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { compareVersions } from '../shared/versions.ts';

/**
 * What the Windows app remembers about updates between runs (Wave 0 task 0.6), kept in
 * <userData>/updates/state.json. No Electron imports, so the rules are unit tested on any machine.
 *
 * The life of one update:
 *   idle → installing (the old version stopped the hub, kept a copy of the data and its own installer, then ran the
 *   new installer) → starting (the new version is up but not yet proven) → idle (it stayed up: release notes show once)
 * or, when the new version cannot start:
 *   starting → rolling_back (it restored the data copy and ran the old installer) → rolled_back (the old version is
 *   back, and the new version is never tried again on this PC).
 */

export type UpdatePhase = 'idle' | 'installing' | 'starting' | 'rolling_back' | 'rolled_back';

export interface UpdateState {
  phase: UpdatePhase;
  /** The version that ran before the update, and the one being installed. */
  from?: string;
  to?: string;
  /** Starts of the new version that did not reach healthy. */
  attempts?: number;
  /** Release notes of `to`, as the update feed gave them. */
  notes?: string;
  /** The previous version's installer (signature checked), kept for a rollback. */
  rollbackInstaller?: string;
  /** A copy of the outlet data taken just before the installer ran (null on a PC that was not set up). */
  preUpdateDb?: string | null;
  at?: string;
  /** Versions that failed to start on this PC: never offered again. */
  badVersions: string[];
  /** The version whose release notes the app shows once, at its next start. */
  showNotesFor?: string | null;
  /** Release notes per installed version (the last few), for the Updates screen. */
  notesByVersion?: Record<string, string>;
  /** The last rollback, for the Updates screen. */
  rolledBack?: { from: string; to: string; at: string; reason: string } | null;
  /** Installs that did not take (the old version started again) per version. */
  failedInstalls?: Record<string, number>;
}

/** Starts of a new version that may fail before it is rolled back. */
export const MAX_START_ATTEMPTS = 3;
/** An installer that leaves the old version in place this many times is not tried again. */
export const MAX_FAILED_INSTALLS = 2;

export const emptyState = (): UpdateState => ({ phase: 'idle', badVersions: [] });

export const stateFile = (updatesDir: string) => path.join(updatesDir, 'state.json');

export function readState(updatesDir: string): UpdateState {
  const f = stateFile(updatesDir);
  if (!existsSync(f)) return emptyState();
  try {
    const s = JSON.parse(readFileSync(f, 'utf8')) as UpdateState;
    return { ...emptyState(), ...s, badVersions: Array.isArray(s.badVersions) ? s.badVersions : [] };
  } catch {
    return emptyState();
  }
}

export function writeState(updatesDir: string, s: UpdateState) {
  mkdirSync(updatesDir, { recursive: true });
  const f = stateFile(updatesDir);
  writeFileSync(`${f}.tmp`, JSON.stringify(s, null, 2));
  renameSync(`${f}.tmp`, f);
}

export type BootAction =
  /** Nothing pending: start as usual. */
  | { kind: 'normal' }
  /** A new version starting: start, then mark healthy once it has stayed up. */
  | { kind: 'verify' }
  /** The new version failed to start too often: restore and reinstall the old one. */
  | { kind: 'rollback'; reason: string };

/** What to do when the app starts as `version`. Returns the state to save and the action. */
export function onBoot(s: UpdateState, version: string, now: Date): { state: UpdateState; action: BootAction } {
  const at = now.toISOString();
  if ((s.phase === 'installing' || s.phase === 'starting') && s.to === version) {
    const attempts = (s.attempts ?? 0) + 1;
    if (attempts > MAX_START_ATTEMPTS) {
      return { state: { ...s, attempts }, action: { kind: 'rollback', reason: `Version ${version} did not start after ${MAX_START_ATTEMPTS} tries.` } };
    }
    return { state: { ...s, phase: 'starting', attempts }, action: { kind: 'verify' } };
  }
  if (s.phase === 'installing' && s.from === version && s.to) {
    // The installer ran but the old version is still here.
    const n = (s.failedInstalls?.[s.to] ?? 0) + 1;
    const bad = n >= MAX_FAILED_INSTALLS ? [...new Set([...s.badVersions, s.to])] : s.badVersions;
    return { state: { ...s, phase: 'idle', showNotesFor: null, failedInstalls: { ...s.failedInstalls, [s.to]: n }, badVersions: bad, at }, action: { kind: 'normal' } };
  }
  if (s.phase === 'rolling_back') {
    if (s.from === version && s.to) {
      return {
        state: { ...s, phase: 'rolled_back', showNotesFor: null, badVersions: [...new Set([...s.badVersions, s.to])], rolledBack: { from: s.to, to: version, at, reason: s.rolledBack?.reason ?? `Version ${s.to} did not start.` } },
        action: { kind: 'normal' },
      };
    }
    if (s.to === version) {
      // The old installer did not take: try once more, then stay put.
      const attempts = (s.attempts ?? 0) + 1;
      if (attempts <= MAX_START_ATTEMPTS + 2) return { state: { ...s, attempts }, action: { kind: 'rollback', reason: s.rolledBack?.reason ?? 'Rollback did not finish.' } };
      return { state: { ...s, phase: 'starting', attempts }, action: { kind: 'verify' } };
    }
  }
  return { state: s, action: { kind: 'normal' } };
}

/** The new version stayed up: the update is done. Its release notes (shown once, from its first start) stay listed. */
export function markHealthy(s: UpdateState, version: string): UpdateState {
  if (s.phase !== 'starting' || s.to !== version) return s;
  const notesByVersion = keepLast({ ...s.notesByVersion, ...(s.notes ? { [version]: s.notes } : {}) }, 5);
  return { phase: 'idle', badVersions: s.badVersions, failedInstalls: s.failedInstalls, showNotesFor: s.showNotesFor ?? null, notesByVersion, rolledBack: null, from: s.from, to: version, at: new Date().toISOString() };
}

/** About to run the old installer again. */
export function markRollingBack(s: UpdateState, reason: string, now: Date): UpdateState {
  return { ...s, phase: 'rolling_back', rolledBack: { from: s.to ?? '', to: s.from ?? '', at: now.toISOString(), reason } };
}

/** About to run a new installer. */
export function markInstalling(s: UpdateState, i: { from: string; to: string; notes: string; rollbackInstaller: string; preUpdateDb: string | null }, now: Date): UpdateState {
  return { ...s, phase: 'installing', ...i, showNotesFor: i.to, attempts: 0, at: now.toISOString(), rolledBack: s.phase === 'rolled_back' ? s.rolledBack : null };
}

/** True when `version` may be offered on this PC. */
export const mayOffer = (s: UpdateState, version: string) => !s.badVersions.includes(version);

function keepLast(m: Record<string, string>, n: number) {
  const keys = Object.keys(m).sort(compareVersions).slice(-n);
  return Object.fromEntries(keys.map((k) => [k, m[k]]));
}
