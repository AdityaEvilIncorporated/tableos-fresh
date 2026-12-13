import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKUP, NAMES, backupRegion, sqlBackupFlags, type Cmd } from '../go-live/resources.ts';
import { gcloudRunner, show, type Runner } from '../go-live/runner.ts';

/**
 * Restore tools (docs/runbook-restore.md). Every restore goes to a NEW instance first; production is switched
 * over only with --switch, after the checks. Without --apply the commands are printed and nothing runs.
 */
const USAGE = `Usage:
  db:restore -- --project <ID> --backup <backup id> [--apply]                 whole database from an automated backup
  db:restore -- --project <ID> --pitr <time> [--apply]                        whole database at a point in time (e.g. 2026-12-20T14:05:00+05:30)
  db:restore -- --project <ID> --restaurant <id> --pitr <time> [--replace] [--apply]   one restaurant only
  db:restore -- --project <ID> --switch <restored instance> --since <time> [--apply]   point the app at a restored instance
  db:restore -- --project <ID> --drop <instance> [--apply]                    delete a restore or clone instance
Options: --region asia-south1, --source tableos-db (current production instance).`;

type Flags = Record<string, string | true>;
export class UsageError extends Error {}

export function parse(argv: string[]): Flags {
  const f: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new UsageError(`Unexpected argument "${a}".\n${USAGE}`);
    const k = a.slice(2);
    if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) f[k] = argv[++i];
    else f[k] = true;
  }
  return f;
}

const str = (f: Flags, k: string) => (typeof f[k] === 'string' ? (f[k] as string) : undefined);
function need(f: Flags, k: string) {
  const v = str(f, k);
  if (!v) throw new UsageError(`Missing --${k}.\n${USAGE}`);
  return v;
}

/** Point in time as UTC ISO; refuses times in the future or older than the 7 days of logs. */
export function pitrTime(v: string, now = new Date()) {
  const t = new Date(v);
  if (Number.isNaN(t.getTime())) throw new UsageError(`"${v}" is not a time. Use e.g. 2026-12-20T14:05:00+05:30.`);
  if (t > now) throw new UsageError('That time is in the future.');
  if (now.getTime() - t.getTime() > BACKUP.logDays * 86400_000) throw new UsageError(`Point-in-time recovery reaches back ${BACKUP.logDays} days. Use --backup or the off-site export instead.`);
  return t.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

const g = (...args: string[]): Cmd => ({ args });
const stamp = (d = new Date()) => d.toISOString().replace(/\D/g, '').slice(0, 12);

export interface Plan {
  title: string;
  cmds: Cmd[];
  /** Steps that need values read at run time (secrets): run only with --apply. */
  dynamic?: (run: Runner) => Cmd[];
  next: string[];
}

export function plan(f: Flags, now = new Date()): Plan {
  const project = need(f, 'project');
  const region = str(f, 'region') ?? 'asia-south1';
  const source = str(f, 'source') ?? NAMES.sql;
  const P = ['--project', project];
  const conn = (i: string) => `${project}:${region}:${i}`;

  if (str(f, 'drop')) {
    const name = need(f, 'drop');
    if (name === source) throw new UsageError(`Refusing to delete ${name}: it is the production instance.`);
    return { title: `Delete instance ${name}`, cmds: [g('sql', 'instances', 'delete', name, ...P, '--quiet')], next: [] };
  }

  if (str(f, 'switch')) {
    const target = need(f, 'switch');
    const since = new Date(need(f, 'since'));
    if (Number.isNaN(since.getTime())) throw new UsageError('--since must be the restore point, e.g. 2026-12-20T14:05:00+05:30.');
    const rewrite = (secret: string) => (run: Runner): Cmd[] => {
      const r = run(g('secrets', 'versions', 'access', 'latest', `--secret=${secret}`, ...P));
      if (r.code !== 0) throw new Error(`Could not read secret ${secret}: ${r.stderr.trim()}`);
      const value = r.stdout.trim().replace(/(host=\/cloudsql\/[^:]+:[^:]+:)[^&\s]+/, `$1${target}`);
      return [{ args: ['secrets', 'versions', 'add', secret, '--data-file=-', ...P], input: value }];
    };
    return {
      title: `Switch TableOS to instance ${target} (restore point ${since.toISOString()})`,
      cmds: [
        g('sql', 'instances', 'patch', target, ...sqlBackupFlags, '--quiet', ...P),
        g('run', 'jobs', 'update', NAMES.job, '--region', region, ...P, `--set-cloudsql-instances=${conn(target)}`),
        g('run', 'jobs', 'update', NAMES.backupJob, '--region', region, ...P, `--set-cloudsql-instances=${conn(target)}`, `--update-env-vars=CLOUDSQL_INSTANCE=${target}`),
        g('run', 'services', 'update', NAMES.service, '--region', region, ...P, `--add-cloudsql-instances=${conn(target)}`),
        g('run', 'jobs', 'execute', NAMES.backupJob, '--region', region, ...P, '--wait', `--args=dist/ops/db-jobs.js,bump-epoch,${since.toISOString()}`),
      ],
      dynamic: (run) => [...rewrite(NAMES.secrets.dbUrl)(run), ...rewrite(NAMES.secrets.appDbUrl)(run)],
      next: [
        `The secrets now point at ${target}; the service update above made a new revision that reads them.`,
        `Run smoke checks: npm run go-live -- smoke --url <service url>.`,
        `From now on run go-live update with --sql-instance ${target}.`,
        `Keep ${source} for 7 days, then delete it with --drop ${source} --source ${target}.`,
      ],
    };
  }

  const target = str(f, 'to-instance') ?? `${source}-r${stamp(now)}`;
  if (str(f, 'restaurant')) {
    const rid = need(f, 'restaurant');
    if (!/^[0-9a-f-]{36}$/i.test(rid)) throw new UsageError('--restaurant takes the restaurant id (from the control center URL).');
    const at = pitrTime(need(f, 'pitr'), now);
    const mode = f.replace === true ? 'replace' : 'merge';
    return {
      title: `Restore restaurant ${rid} as it was at ${at} (${mode}) through clone ${target}`,
      cmds: [
        g('sql', 'instances', 'clone', source, target, `--point-in-time=${at}`, ...P),
        g('run', 'jobs', 'update', NAMES.backupJob, '--region', region, ...P, `--add-cloudsql-instances=${conn(target)}`),
        g('run', 'jobs', 'execute', NAMES.backupJob, '--region', region, ...P, '--wait', `--args=dist/ops/db-jobs.js,restore-restaurant,${rid},${target},${mode}`),
        g('run', 'jobs', 'update', NAMES.backupJob, '--region', region, ...P, `--remove-cloudsql-instances=${conn(target)}`),
      ],
      next: [
        'Check the restaurant in the control center (menu, tables, today\'s bills). Its Windows app resends its own changes on the next sync.',
        `Then delete the clone: npm run db:restore -- --project ${project} --drop ${target} --apply`,
      ],
    };
  }
  if (str(f, 'pitr')) {
    const at = pitrTime(need(f, 'pitr'), now);
    return {
      title: `Clone ${source} as it was at ${at} into new instance ${target}`,
      cmds: [g('sql', 'instances', 'clone', source, target, `--point-in-time=${at}`, ...P)],
      next: [
        `Check the copy: run the backup job's checks against it, or connect with Cloud SQL Studio as your own account.`,
        `Switch: npm run db:restore -- --project ${project} --switch ${target} --since ${at} --apply`,
      ],
    };
  }
  if (str(f, 'backup')) {
    const id = need(f, 'backup');
    return {
      title: `Restore automated backup ${id} of ${source} into new instance ${target}`,
      cmds: [
        g('sql', 'instances', 'create', target, '--database-version=POSTGRES_16', '--edition=ENTERPRISE', '--tier=db-g1-small',
          '--storage-type=SSD', '--storage-size=10', '--storage-auto-increase', `--region=${region}`, ...P),
        g('sql', 'backups', 'restore', id, `--restore-instance=${target}`, `--backup-instance=${source}`, ...P, '--quiet'),
      ],
      next: [
        `List backups with: gcloud sql backups list --instance=${source} --project ${project}`,
        `Switch: npm run db:restore -- --project ${project} --switch ${target} --since <backup time> --apply`,
      ],
    };
  }
  throw new UsageError(`Say what to restore.\n${USAGE}`);
}

export function main(argv: string[], io: { log: (s: string) => void; run: Runner } = { log: console.log, run: gcloudRunner }): number {
  try {
    const f = parse(argv);
    if (f.help) {
      io.log(USAGE);
      return 0;
    }
    const p = plan(f);
    io.log(p.title);
    if (f.apply !== true) {
      for (const c of p.cmds) io.log(`  ${show(c)}`);
      if (p.dynamic) io.log('  (plus: new versions of the two database secrets pointing at the restored instance)');
      for (const n of p.next) io.log(`Then: ${n}`);
      io.log(`Off-site export bucket for a region loss: gs://${need(f, 'project')}-tableos-backups (region ${backupRegion({ project: '', region: str(f, 'region') ?? 'asia-south1', tag: '' })}).`);
      io.log('Plan only. Nothing was changed. Run again with --apply.');
      return 0;
    }
    const cmds = [...(p.dynamic ? p.dynamic(io.run) : []), ...p.cmds];
    for (const c of cmds) {
      io.log(`$ ${show(c)}`);
      const r = io.run(c);
      if (r.code !== 0) throw new Error(`Command failed (exit ${r.code}): ${show(c)}\n${r.stderr.trim() || r.stdout.trim()}`);
    }
    for (const n of p.next) io.log(`Next: ${n}`);
    return 0;
  } catch (e) {
    io.log((e as Error).message);
    return e instanceof UsageError ? 2 : 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
