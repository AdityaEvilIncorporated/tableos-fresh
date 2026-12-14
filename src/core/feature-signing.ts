import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';

/**
 * Signing of the outlet hub's entitlement snapshot (docs/features/feature-switches-spec.md section 5).
 *
 * FEATURE_SIGNING_KEY (64 hex characters) is the seed of an Ed25519 key. The cloud signs with it; the Windows app only
 * ever holds the public half, so a billing PC can check a snapshot but never make one. The snapshot travels as the
 * exact JSON text that was signed, so nothing has to be re-encoded before it is checked.
 */

const DEV_SEED = 'dev-only-feature-signing-key-not-for-production';
const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');

let cached: { seed: string; key: KeyObject; publicKey: string; keyId: string } | null = null;

function seedBytes(raw: string): Buffer {
  if (/^[0-9a-f]{64}$/i.test(raw)) return Buffer.from(raw, 'hex');
  // Any other text (the dev key, or a secret in another format) is hashed to 32 bytes.
  return createHash('sha256').update(raw).digest();
}

export function signingSeed(): string {
  const s = process.env.FEATURE_SIGNING_KEY;
  if (s) return s;
  if (process.env.NODE_ENV === 'production') throw new Error('Set FEATURE_SIGNING_KEY (64 hex characters) before starting in production.');
  return DEV_SEED;
}

/** The cloud's signing key, its public half (base64url of the raw 32 bytes) and a short id for that public key. */
export function signingKey() {
  const seed = signingSeed();
  if (cached?.seed === seed) return cached;
  cached = { seed, ...ed25519FromSeed(seed) };
  return cached;
}

/** An Ed25519 key from a seed (64 hex characters, or any other text hashed to 32 bytes), with its public half and id. */
export function ed25519FromSeed(seed: string): { key: KeyObject; publicKey: string; keyId: string } {
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seedBytes(seed)]), format: 'der', type: 'pkcs8' });
  const raw = createPublicKey(key).export({ format: 'jwk' }).x as string;
  return { key, publicKey: raw, keyId: keyIdOf(raw) };
}

export const keyIdOf = (publicKey: string) => createHash('sha256').update(publicKey).digest('base64url').slice(0, 12);

export function signText(text: string): string {
  return sign(null, Buffer.from(text), signingKey().key).toString('base64url');
}

/** True when `signature` is the cloud's signature of exactly `text` under `publicKey` (base64url raw Ed25519 key). */
export function verifyText(text: string, signature: string, publicKey: string): boolean {
  try {
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' });
    return verify(null, Buffer.from(text), key, Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}
