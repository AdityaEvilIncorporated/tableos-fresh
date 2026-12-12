import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

/** Staff PINs: 4 digits. Stored as a salted scrypt hash, never in clear. */
export const PIN_PATTERN = /^\d{4}$/;

const N = 16384;
const KEYLEN = 32;

function scryptAsync(pin: string, salt: Buffer, n: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(pin, salt, KEYLEN, { N: n, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

/** "scrypt$<N>$<salt b64>$<hash b64>" */
export async function hashPin(pin: string): Promise<string> {
  if (!PIN_PATTERN.test(pin)) throw new RangeError('A PIN is exactly 4 digits.');
  const salt = randomBytes(16);
  const key = await scryptAsync(pin, salt, N);
  return `scrypt$${N}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPin(pin: string, stored: string): Promise<boolean> {
  const [algo, n, salt, hash] = stored.split('$');
  if (algo !== 'scrypt' || !n || !salt || !hash || typeof pin !== 'string') return false;
  const expected = Buffer.from(hash, 'base64');
  const key = await scryptAsync(pin, Buffer.from(salt, 'base64'), Number(n));
  return key.length === expected.length && timingSafeEqual(key, expected);
}

/** Deterministic HMAC of the PIN keyed per outlet: finds the staff member and keeps PINs unique per outlet. */
export function pinLookup(pin: string, outletPinKey: string): string {
  return createHmac('sha256', Buffer.from(outletPinKey, 'hex')).update(pin).digest('hex');
}

export const newPinKey = () => randomBytes(32).toString('hex');
