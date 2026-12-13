import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COSTS, usd } from './costs.ts';
import { createSteps, finalExportCmd, rotateDbPasswordCmds, migrateCmd, setUrlCmd, sqlName, teardownSteps, urlCmd, type Cmd, type Config, type Step } from './resources.ts';
import { gcloudRunner, show, type Runner } from './runner.ts';
import { smoke } from './smoke.ts';

const USAGE = `Usage:
  go-live --billing-account <ID> --project <ID> [--apply --admin-email <email>] [--region asia-south1]
  go-live update --project <ID> [--apply] [--sql-instance <name>] [--alert-email <email>]
  go-live teardown --project <ID> --apply --confirm <ID>
  go-live rotate-db-password --project <ID> [--apply] [--sql-instance <name>]
  go-live smoke --url <https://...>

Without --apply nothing is created or changed: the plan is printed.`;

export class UsageError extends Error {}

type Flags = Record<string, string | true>;

export function parseArgs(argv: string[]): { command: string; flags: Flags } {
  let command = 'create';
  const flags: Flags = {};
  const rest = [...argv];
  if (rest[0] && !rest[0].startsWith('--')) command = rest.shift()!;
  if (!['create', 'update', 'teardown', 'smoke', 'help', 'rotate-db-password'].includes(command)) throw new UsageError(`Unknown command "${command}".\n${USAGE}`);
  while (rest.length) {
    const a = rest.shift()!;
    if (!a.startsWith('--')) throw new UsageError(`Unexpected argument "${a}".\n${USAGE}`);
    const [k, inline] = a.slice(2).split('=', 2);
    if (inline !== undefined) flags[k] = inline;
    else if (rest[0] !== undefined && !rest[0].startsWith('--')) flags[k] = rest.shift()!;
    else flags[k] = true;
  }
  return { command, flags };
}

function need(flags: Flags, name: string): string {
  const v = flags[name];
  if (typeof v !== 'string' || !v) throw new UsageError(`Missing --${name}.\n${USAGE}`);
  return v;
}

interface Io {
  log: (s: string) => void;
  run: Runner;
  smoke: typeof smoke;
}

function exec(io: Io, cmd: Cmd) {
  io.log(`$ ${show(cmd)}`);
  const r = io.run(cmd);
  if (r.code !== 0) throw new Error(`Command failed (exit ${r.code}): ${show(cmd)}\n${r.stderr.trim() || r.stdout.trim()}`);
  return r.stdout.trim();
}

function exists(io: Io, args: string[], match?: string): boolean {
  const r = io.run({ args });
  return r.code === 0 && r.stdout.trim() !== '' && (!match || r.stdout.includes(match));
}

/** The installer's first-run screen is prefilled from a build-time variable; say how to point it at this deployment. */
export function installerNote(url: string) {
  return `Windows app: set the GitHub repository variable TABLEOS_DEFAULT_SERVER_URL to ${url} (Settings > Secrets and variables > Actions > Variables), then run the "Windows app" workflow. Its installer's first-run screen is then prefilled with this address.`;
}

/** Runs a read-only gcloud command and returns its output ('' on failure). */
const reader = (io: Io) => (args: string[]) => {
  const r = io.run({ args });
  return r.code === 0 ? r.stdout.trim() : '';
};

/** Creates a step unless it exists, then runs its follow-up commands. */
function ensure(io: Io, c: Config, s: Step) {
  if (s.exists && exists(io, s.exists, s.existsMatch)) io.log(`- ${s.title}: exists, skipping`);
  else {
    io.log(`- ${s.title}: creating`);
    for (const cmd of s.create(c)) exec(io, cmd);
  }
  for (const cmd of s.after?.(c, reader(io)) ?? []) exec(io, cmd);
}

/** Backup pieces that update also brings in line, so deployments made before backups existed get them. */
const BACKUP_KEYS = ['backup-service-account', 'backup-bucket', 'sql-backups', 'backup-job', 'backup-schedule', 'alert-channel', 'alert-policies'];

async function runSmoke(io: Io, url: string): Promise<boolean> {
  io.log(`Smoke checks against ${url}:`);
  const results = await io.smoke(url);
  for (const r of results) io.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.url}  ${r.detail}`);
  return results.every((r) => r.ok);
}

async function deployAndCheck(io: Io, c: Config, admin?: { email: string; token: string }) {
  exec(io, migrateCmd(c, admin));
  const deploy = createSteps(c).find((s) => s.key === 'service')!;
  for (const cmd of deploy.create(c)) exec(io, cmd);
  const url = exec(io, urlCmd(c)).split('\n').pop()!.trim();
  if (!/^https?:\/\//.test(url)) throw new Error(`Could not read the Cloud Run URL (got "${url}"). Check the service in the Cloud console.`);
  exec(io, setUrlCmd(c, url));
  if (admin) io.log(`Admin setup link: ${url}/admin/setup/${admin.token} (valid 24 hours)`);
  if (!(await runSmoke(io, url))) {
    io.log('Smoke checks failed. The deployment is up but not healthy: check the Cloud Run logs, fix, then run go-live update --apply.');
    return 1;
  }
  io.log(`TableOS is live at ${url}`);
  io.log(installerNote(url));
  return 0;
}

async function create(io: Io, flags: Flags): Promise<number> {
  const c: Config = {
    billingAccount: need(flags, 'billing-account'),
    project: need(flags, 'project'),
    region: typeof flags.region === 'string' ? flags.region : 'asia-south1',
    tag: typeof flags.tag === 'string' ? flags.tag : `v${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`,
  };
  const apply = flags.apply === true;
  const adminEmail = apply ? need(flags, 'admin-email') : typeof flags['admin-email'] === 'string' ? flags['admin-email'] : undefined;
  c.alertEmail = typeof flags['alert-email'] === 'string' ? flags['alert-email'] : adminEmail;
  const steps = createSteps(c);

  if (!apply) {
    io.log(`TableOS deployment plan for project ${c.project} in ${c.region}:\n`);
    let total = 0;
    steps.forEach((s, i) => {
      const cost = COSTS[s.cost];
      total += cost.usd;
      io.log(`${i + 1}. ${s.title}`);
      io.log(`   Estimated ${usd(cost.usd)} per month (${cost.basis})`);
      for (const cmd of s.create(c)) io.log(`   ${show(cmd)}`);
      for (const cmd of s.after?.(c, () => '') ?? []) io.log(`   ${show(cmd)}`);
    });
    io.log(`${steps.length + 1}. Run database migrations and create the first admin${adminEmail ? ` (${adminEmail})` : ''}, then deploy and run smoke checks`);
    io.log(`   ${show(migrateCmd(c))}`);
    io.log('');
    io.log(`Estimated monthly cost (list prices, asia-south1): ${usd(Math.round(total * 100) / 100)}`);
    io.log('Dry run only. Nothing was created. Run again with --apply to create these resources.');
    return 0;
  }

  io.log(`Creating TableOS in project ${c.project} (${c.region}).`);
  for (const s of steps) {
    if (s.key === 'service') continue; // deployed after migrations
    ensure(io, c, s);
  }
  return deployAndCheck(io, c, { email: adminEmail!, token: randomBytes(24).toString('base64url') });
}

function rotate(io: Io, flags: Flags): number {
  const c: Config = {
    project: need(flags, 'project'),
    region: typeof flags.region === 'string' ? flags.region : 'asia-south1',
    tag: '',
    sqlInstance: typeof flags['sql-instance'] === 'string' ? flags['sql-instance'] : undefined,
  };
  const cmds = rotateDbPasswordCmds(c);
  if (flags.apply !== true) {
    io.log(`Password rotation plan for project ${c.project}: new secret versions, new owner password, app role password set by the migration job, new service revision.`);
    for (const cmd of cmds) io.log(`   ${show(cmd)}`);
    io.log('Plan only. Nothing was changed. Run again with --apply, at a quiet hour (requests may fail for about a minute).');
    return 0;
  }
  for (const cmd of cmds) exec(io, cmd);
  io.log('Database passwords rotated. The nightly backup job uses the new secret on its next run. Next rotation is due in 90 days.');
  return 0;
}

async function update(io: Io, flags: Flags): Promise<number> {
  const c: Config = {
    project: need(flags, 'project'),
    region: typeof flags.region === 'string' ? flags.region : 'asia-south1',
    tag: typeof flags.tag === 'string' ? flags.tag : `v${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`,
    sqlInstance: typeof flags['sql-instance'] === 'string' ? flags['sql-instance'] : undefined,
    alertEmail: typeof flags['alert-email'] === 'string' ? flags['alert-email'] : undefined,
  };
  const steps = createSteps(c);
  const backups = steps.filter((s) => BACKUP_KEYS.includes(s.key));
  const plan = [
    ...steps.find((s) => s.key === 'image')!.create(c), ...steps.find((s) => s.key === 'job')!.create(c),
    ...backups.flatMap((s) => [...s.create(c), ...(s.after?.(c, () => '') ?? [])]),
    migrateCmd(c), ...steps.find((s) => s.key === 'service')!.create(c),
  ];
  if (flags.apply !== true) {
    io.log(`Update plan for project ${c.project} (${c.region}): build a new image, migrate, bring backups in line (created only if missing), deploy a new revision, run smoke checks.`);
    for (const cmd of plan) io.log(`   ${show(cmd)}`);
    io.log('Plan only. Nothing was changed. Run again with --apply to update.');
    return 0;
  }
  for (const cmd of [...steps.find((s) => s.key === 'image')!.create(c), ...steps.find((s) => s.key === 'job')!.create(c)]) exec(io, cmd);
  for (const s of backups) {
    // The job is redeployed on every update so it runs the new image; the rest only if missing.
    if (s.key === 'backup-job' || s.key === 'sql-backups') for (const cmd of s.create(c)) exec(io, cmd);
    else ensure(io, c, s);
  }
  return deployAndCheck(io, c);
}

function teardown(io: Io, flags: Flags): number {
  const project = need(flags, 'project');
  const c: Config = { project, region: typeof flags.region === 'string' ? flags.region : 'asia-south1', tag: 'none', sqlInstance: typeof flags['sql-instance'] === 'string' ? flags['sql-instance'] : undefined };
  if (flags.confirm !== project) throw new UsageError(`This deletes all restaurant data. Add --confirm ${project} to continue.`);
  const steps = teardownSteps(c);
  if (flags.apply !== true) {
    io.log(`Teardown plan for project ${project} (the project itself is kept):`);
    io.log(`   First, a full export that is kept: ${show(finalExportCmd(c, '<time>'))}`);
    for (const s of steps) io.log(`   ${s.title}: ${show({ args: s.del })}`);
    io.log('The backup bucket is kept. Plan only. Nothing was deleted. Run again with --apply to delete.');
    return 0;
  }
  // Never delete the data without a copy outside the instance: refuse if the export fails.
  if (exists(io, ['sql', 'instances', 'describe', sqlName(c), '--project', project])) {
    const cmd = finalExportCmd(c, new Date().toISOString().replace(/\D/g, '').slice(0, 14));
    io.log(`- Final export before deleting the database: ${show(cmd)}`);
    const r = io.run(cmd);
    if (r.code !== 0) {
      throw new Error(`The final export failed, so nothing was deleted. Fix it (does the backup bucket exist? run go-live update --apply), then run teardown again.\n${r.stderr.trim()}`);
    }
  }
  for (const s of steps) {
    if (!exists(io, s.exists)) {
      io.log(`- ${s.title}: not found, skipping`);
      continue;
    }
    io.log(`- ${s.title}: deleting`);
    exec(io, { args: s.del });
  }
  io.log(`TableOS was removed from project ${project}. The project, its billing link, the service accounts and the backup bucket were kept.`);
  return 0;
}

export async function main(argv: string[], io: Io = { log: (s) => console.log(s), run: gcloudRunner, smoke }): Promise<number> {
  try {
    const { command, flags } = parseArgs(argv);
    if (command === 'help' || flags.help) {
      io.log(USAGE);
      return 0;
    }
    if (command === 'smoke') return (await runSmoke(io, need(flags, 'url'))) ? 0 : 1;
    if (command === 'update') return await update(io, flags);
    if (command === 'teardown') return teardown(io, flags);
    if (command === 'rotate-db-password') return rotate(io, flags);
    return await create(io, flags);
  } catch (e) {
    io.log((e as Error).message);
    return e instanceof UsageError ? 2 : 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
