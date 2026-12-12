import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT } from '../paths.ts';

/**
 * A fake `gcloud` first on PATH that logs every call. describe/list fail (missing) unless
 * FAKE_EXISTS=1; asking for the service URL returns the local app; everything else succeeds.
 */
export function fakeGcloud() {
  const dir = mkdtempSync(join(tmpdir(), 'fake-gcloud-'));
  const log = join(dir, 'cmds.log');
  writeFileSync(
    join(dir, 'gcloud'),
    `#!/bin/sh
echo "gcloud $*" >> "${log}"
case "$*" in *"status.url"*) echo "http://localhost:${process.env.PORT ?? 3000}"; exit 0;; esac
case "$*" in *describe*|*" list"*) if [ "$FAKE_EXISTS" = "1" ]; then echo "name: ok"; exit 0; fi; echo "ERROR: NOT_FOUND" >&2; exit 1;; esac
cat > /dev/null
exit 0
`,
  );
  chmodSync(join(dir, 'gcloud'), 0o755);
  return { dir, commands: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []) };
}

export function goLive(args: string[], env: Record<string, string> = {}, fake = fakeGcloud()) {
  const r = spawnSync('npx', ['go-live', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, ...env },
  });
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`, fake };
}

export const MUTATING = /\b(create|update|delete|deploy|submit|add-iam-policy-binding|enable|set|import|link|push|execute|build)\b/;
