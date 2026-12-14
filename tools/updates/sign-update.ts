import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { signInstaller, updatePublicKey } from '../../src/core/update-signing.ts';

/**
 * Update signing for the Windows app (Wave 0 task 0.6).
 *
 *   tsx tools/updates/sign-update.ts sign <installer.exe> <version>   writes <installer.exe>.sig
 *   tsx tools/updates/sign-update.ts public-key                       prints the key the installer build carries
 *   tsx tools/updates/sign-update.ts keygen                           prints a new seed (tests and drills only)
 *
 * The seed comes from UPDATE_SIGNING_KEY (64 hex characters). It is never printed.
 */
const [cmd, ...args] = process.argv.slice(2);
const seed = () => {
  const s = process.env.UPDATE_SIGNING_KEY;
  if (!s) throw new Error('Set UPDATE_SIGNING_KEY first.');
  return s;
};

if (cmd === 'sign') {
  const [file, version] = args;
  if (!file || !version) throw new Error('Usage: sign <installer.exe> <version>');
  const sig = await signInstaller(file, path.basename(file), version, seed());
  writeFileSync(`${file}.sig`, JSON.stringify(sig, null, 2) + '\n');
  console.log(`Signed ${path.basename(file)} ${version} (key ${sig.keyId})`);
} else if (cmd === 'public-key') {
  process.stdout.write(updatePublicKey(seed()));
} else if (cmd === 'keygen') {
  process.stdout.write(randomBytes(32).toString('hex'));
} else {
  console.error('Commands: sign <installer> <version> | public-key | keygen');
  process.exit(2);
}
