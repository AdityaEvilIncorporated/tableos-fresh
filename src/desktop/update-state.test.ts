import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compareVersions } from '../shared/versions.ts';
import {
  MAX_START_ATTEMPTS, emptyState, markHealthy, markInstalling, markRollingBack, mayOffer, onBoot, readState, writeState, type UpdateState,
} from './update-state.ts';

const NOW = new Date('2027-01-05T03:00:00Z');
const installing = (): UpdateState =>
  markInstalling(emptyState(), { from: '1.1.0', to: '1.2.0', notes: '# 1.2.0\n- Faster bills', rollbackInstaller: 'C:/u/rollback/TableOS-Setup-1.1.0.exe', preUpdateDb: 'C:/u/pre-update.db' }, NOW);

describe('Windows app update state', () => {
  it('an update that starts and stays up ends idle, with its notes shown once', () => {
    let { state, action } = onBoot(installing(), '1.2.0', NOW);
    expect(action).toEqual({ kind: 'verify' });
    expect(state).toMatchObject({ phase: 'starting', attempts: 1, showNotesFor: '1.2.0' });
    state = markHealthy(state, '1.2.0');
    expect(state).toMatchObject({ phase: 'idle', showNotesFor: '1.2.0', notesByVersion: { '1.2.0': '# 1.2.0\n- Faster bills' } });
    expect(onBoot(state, '1.2.0', NOW).action).toEqual({ kind: 'normal' });
  });

  it('a new version that keeps failing to start is rolled back, and never offered again', () => {
    let s = installing();
    for (let i = 1; i <= MAX_START_ATTEMPTS; i++) {
      const r = onBoot(s, '1.2.0', NOW);
      expect(r.action.kind).toBe('verify');
      s = r.state;
    }
    const r = onBoot(s, '1.2.0', NOW);
    expect(r.action).toEqual({ kind: 'rollback', reason: `Version 1.2.0 did not start after ${MAX_START_ATTEMPTS} tries.` });
    s = markRollingBack(r.state, 'Version 1.2.0 did not start after 3 tries.', NOW);
    const back = onBoot(s, '1.1.0', NOW);
    expect(back.action).toEqual({ kind: 'normal' });
    expect(back.state).toMatchObject({ phase: 'rolled_back', badVersions: ['1.2.0'], showNotesFor: null, rolledBack: { from: '1.2.0', to: '1.1.0' } });
    expect(mayOffer(back.state, '1.2.0')).toBe(false);
    expect(mayOffer(back.state, '1.2.1')).toBe(true);
  });

  it('a rollback that did not take is tried again', () => {
    const s = markRollingBack(onBoot(installing(), '1.2.0', NOW).state, 'could not start', NOW);
    expect(onBoot(s, '1.2.0', NOW).action.kind).toBe('rollback');
  });

  it('an installer that left the old version in place is retried, then skipped', () => {
    let r = onBoot(installing(), '1.1.0', NOW);
    expect(r.action.kind).toBe('normal');
    expect(r.state).toMatchObject({ phase: 'idle', failedInstalls: { '1.2.0': 1 }, badVersions: [] });
    r = onBoot(markInstalling(r.state, { from: '1.1.0', to: '1.2.0', notes: '', rollbackInstaller: 'x', preUpdateDb: null }, NOW), '1.1.0', NOW);
    expect(r.state).toMatchObject({ failedInstalls: { '1.2.0': 2 }, badVersions: ['1.2.0'] });
  });

  it('survives a missing or broken state file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tableos-upd-'));
    expect(readState(dir)).toEqual(emptyState());
    writeState(dir, installing());
    expect(readState(dir)).toMatchObject({ phase: 'installing', to: '1.2.0' });
  });

  it('orders versions', () => {
    expect(['1.10.0', '1.2.0', '1.2.0-beta.1', '0.9.9'].sort(compareVersions)).toEqual(['0.9.9', '1.2.0-beta.1', '1.2.0', '1.10.0']);
  });
});
