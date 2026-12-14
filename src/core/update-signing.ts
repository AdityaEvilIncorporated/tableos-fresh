import { createHash, sign } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { ed25519FromSeed, verifyText } from './feature-signing.ts';

/**
 * Signatures for Windows app updates (Wave 0 task 0.6). The release workflow signs each installer with
 * UPDATE_SIGNING_KEY (the seed of an Ed25519 key, kept only as a GitHub secret); the installer build carries the public
 * half, and the app installs nothing whose signature does not check out under it. This is on top of the SHA-512
 * that electron-updater already checks against latest.yml: that one proves the download is complete, this one proves
 * TableOS made it.
 *
 * The signature sits next to the installer as `<installer>.sig`, a small JSON file.
 */

export interface UpdateSignature {
  v: 1;
  /** The installer's file name, for example TableOS-Setup-1.1.0.exe. */
  file: string;
  version: string;
  /** Base64 SHA-512 of the installer (the same form as latest.yml). */
  sha512: string;
  keyId: string;
  /** Base64url Ed25519 signature of signedText(). */
  signature: string;
}

export const signedText = (file: string, version: string, sha512: string) => `tableos-update\n1\n${file}\n${version}\n${sha512}`;

export function sha512File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha512');
    createReadStream(file)
      .on('data', (d) => h.update(d))
      .on('error', reject)
      .on('end', () => resolve(h.digest('base64')));
  });
}

/** Sign an installer with the seed of the update signing key. */
export async function signInstaller(file: string, name: string, version: string, seed: string): Promise<UpdateSignature> {
  const k = ed25519FromSeed(seed);
  const sha512 = await sha512File(file);
  const signature = sign(null, Buffer.from(signedText(name, version, sha512)), k.key).toString('base64url');
  return { v: 1, file: name, version, sha512, keyId: k.keyId, signature };
}

/** The public half (base64url) of the update signing key, which the installer build carries. */
export const updatePublicKey = (seed: string) => ed25519FromSeed(seed).publicKey;

export type SignatureCheck = { ok: true } | { ok: false; reason: string };

/**
 * Check a downloaded installer against its signature file. `expected` is what the update feed said this download is
 * (name and version), so a valid signature for another installer cannot be swapped in.
 */
export async function checkInstaller(
  file: string,
  sigText: string,
  publicKey: string,
  expected: { file: string; version: string },
): Promise<SignatureCheck> {
  if (!publicKey) return { ok: false, reason: 'This copy of TableOS has no update key, so it cannot check updates.' };
  let s: UpdateSignature;
  try {
    s = JSON.parse(sigText) as UpdateSignature;
  } catch {
    return { ok: false, reason: 'The update signature could not be read.' };
  }
  if (s?.v !== 1 || typeof s.signature !== 'string' || typeof s.sha512 !== 'string') return { ok: false, reason: 'The update signature could not be read.' };
  if (s.file !== expected.file || s.version !== expected.version) return { ok: false, reason: `The signature is for ${s.file} ${s.version}, not ${expected.file} ${expected.version}.` };
  if (!verifyText(signedText(s.file, s.version, s.sha512), s.signature, publicKey)) return { ok: false, reason: 'The update is not signed by TableOS.' };
  const actual = await sha512File(file);
  if (actual !== s.sha512) return { ok: false, reason: 'The downloaded update does not match its signature.' };
  return { ok: true };
}
