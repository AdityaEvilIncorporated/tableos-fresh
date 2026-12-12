import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Fake `gcloud` placed first on PATH. Every invocation is appended to a log file.
 *  - describe/list-style commands fail (resource missing) unless FAKE_EXISTS=1
 *  - anything that asks for a service URL prints the local app address
 *  - everything else succeeds silently
 */
export function fakeGcloud() {
  const dir = mkdtempSync(join(tmpdir(), 'fake-gcloud-'));
  const log = join(dir, 'calls.log');
  const script = `#!/bin/sh
echo "$0 $*" >> "${log}"
echo "gcloud $*" >> "${log}.cmds"
case "$*" in
  *"--format"*"url"*|*"status.url"*) echo "http://localhost:${process.env.PORT}"; exit 0;;
esac
case "$*" in
  *describe*|*" list"*|*"secrets versions access"*)
    if [ "$FAKE_EXISTS" = "1" ]; then echo "ok"; exit 0; fi
    echo "ERROR: NOT_FOUND" >&2; exit 1;;
esac
exit 0
`;
  const bin = join(dir, 'gcloud');
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  for (const other of ['docker']) {
    const p = join(dir, other);
    writeFileSync(p, `#!/bin/sh\necho "${other} $*" >> "${log}.cmds"\nexit 0\n`);
    chmodSync(p, 0o755);
  }
  return {
    dir,
    commands: () => (existsSync(`${log}.cmds`) ? readFileSync(`${log}.cmds`, 'utf8').split('\n').filter(Boolean) : []),
  };
}

export function goLive(args: string[], env: Record<string, string> = {}, fake = fakeGcloud()) {
  const r = spawnSync('npx', ['go-live', ...args], {
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, ...env },
  });
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`, fake };
}

export const MUTATING = /\b(create|update|delete|deploy|submit|add-iam-policy-binding|enable|set|import|link|push|execute|build)\b/;
