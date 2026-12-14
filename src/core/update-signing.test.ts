import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkInstaller, signInstaller, updatePublicKey } from './update-signing.ts';

const SEED = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);

function installer(bytes = 'MZ fake installer bytes') {
  const dir = mkdtempSync(join(tmpdir(), 'tableos-sig-'));
  const file = join(dir, 'TableOS-Setup-1.2.0.exe');
  writeFileSync(file, bytes);
  return file;
}

describe('Windows app update signatures', () => {
  it('accepts an installer signed with the update key', async () => {
    const f = installer();
    const sig = await signInstaller(f, 'TableOS-Setup-1.2.0.exe', '1.2.0', SEED);
    expect(sig).toMatchObject({ v: 1, file: 'TableOS-Setup-1.2.0.exe', version: '1.2.0' });
    expect(await checkInstaller(f, JSON.stringify(sig), updatePublicKey(SEED), { file: 'TableOS-Setup-1.2.0.exe', version: '1.2.0' })).toEqual({ ok: true });
  });

  it('refuses another key, a changed file, a swapped version and a missing key', async () => {
    const f = installer();
    const exp = { file: 'TableOS-Setup-1.2.0.exe', version: '1.2.0' };
    const other = await signInstaller(f, exp.file, exp.version, OTHER);
    expect(await checkInstaller(f, JSON.stringify(other), updatePublicKey(SEED), exp)).toEqual({ ok: false, reason: 'The update is not signed by TableOS.' });

    const good = await signInstaller(f, exp.file, exp.version, SEED);
    writeFileSync(f, 'MZ tampered');
    expect(await checkInstaller(f, JSON.stringify(good), updatePublicKey(SEED), exp)).toEqual({ ok: false, reason: 'The downloaded update does not match its signature.' });

    const old = await signInstaller(installer(), 'TableOS-Setup-1.1.0.exe', '1.1.0', SEED);
    expect((await checkInstaller(f, JSON.stringify(old), updatePublicKey(SEED), exp)).ok).toBe(false);
    // The signed text covers name and version: editing them breaks the signature.
    expect(await checkInstaller(f, JSON.stringify({ ...old, file: exp.file, version: exp.version }), updatePublicKey(SEED), exp)).toEqual({ ok: false, reason: 'The update is not signed by TableOS.' });

    expect((await checkInstaller(f, 'not json', updatePublicKey(SEED), exp)).ok).toBe(false);
    expect(await checkInstaller(f, JSON.stringify(good), '', exp)).toEqual({ ok: false, reason: 'This copy of TableOS has no update key, so it cannot check updates.' });
  });
});
