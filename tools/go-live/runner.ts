import { spawnSync } from 'node:child_process';
import type { Cmd } from './resources.ts';

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs gcloud. Injectable so tests can record calls instead. */
export type Runner = (cmd: Cmd) => RunResult;

export const gcloudRunner: Runner = (cmd) => {
  const r = spawnSync('gcloud', cmd.args, { input: cmd.input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) return { code: 127, stdout: '', stderr: `Could not run gcloud: ${r.error.message}. Install the Google Cloud CLI and sign in with gcloud auth login.` };
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

/** The command as shown to people, with secret values masked. */
export function show(cmd: Cmd): string {
  let line = ['gcloud', ...cmd.args.map((a) => (/[\s()'"$;&|<>]/.test(a) ? `'${a.replace(/'/g, "'\\''")}'` : a))].join(' ');
  for (const s of cmd.secret ?? []) line = line.split(s).join('****');
  return cmd.input !== undefined ? `${line}  (value from stdin)` : line;
}
