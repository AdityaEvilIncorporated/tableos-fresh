import { describe, expect, it } from 'vitest';
import { main } from './cli.ts';
import type { Cmd } from './resources.ts';

function io(opts: { exists?: boolean; smokeOk?: boolean } = {}) {
  const calls: Cmd[] = [];
  const out: string[] = [];
  return {
    calls,
    text: () => out.join('\n'),
    io: {
      log: (s: string) => out.push(s),
      run: (cmd: Cmd) => {
        calls.push(cmd);
        const a = cmd.args.join(' ');
        if (a.includes('value(status.url)')) return { code: 0, stdout: 'https://tableos-abc-el.a.run.app\n', stderr: '' };
        if (/\b(describe|list)\b/.test(a)) return opts.exists ? { code: 0, stdout: 'name: x', stderr: '' } : { code: 1, stdout: '', stderr: 'NOT_FOUND' };
        return { code: 0, stdout: '', stderr: '' };
      },
      smoke: async (url: string) => [{ url: `${url}/health`, ok: opts.smokeOk ?? true, detail: opts.smokeOk === false ? 'expected 200' : '200 OK' }],
    },
  };
}

const BASE = ['--billing-account', '000000-AAAAAA-BBBBBB', '--project', 'p1'];

describe('go-live', () => {
  it('dry run calls nothing and hides nothing secret', async () => {
    const t = io();
    expect(await main(BASE, t.io)).toBe(0);
    expect(t.calls).toEqual([]);
    expect(t.text()).toMatch(/Dry run only\. Nothing was created\./);
    expect(t.text()).toContain('--password=****');
  });

  it('apply creates in order, migrates before deploying, prints the admin link and live URL', async () => {
    const t = io();
    expect(await main([...BASE, '--apply', '--admin-email', 'a@b.co'], t.io)).toBe(0);
    const cmds = t.calls.map((c) => c.args.join(' '));
    const at = (re: RegExp) => cmds.findIndex((c) => re.test(c));
    expect(at(/^run jobs execute/)).toBeLessThan(at(/^run deploy/));
    expect(at(/^builds submit/)).toBeLessThan(at(/^run jobs deploy/));
    const exec = t.calls.find((c) => c.args.join(' ').startsWith('run jobs execute'))!;
    const token = /ADMIN_SETUP_TOKEN=([\w-]+)/.exec(exec.args.join(' '))![1];
    expect(t.text()).toContain(`Admin setup link: https://tableos-abc-el.a.run.app/admin/setup/${token} (valid 24 hours)`);
    expect(t.text()).toContain('TableOS is live at https://tableos-abc-el.a.run.app');
    expect(t.text()).toContain('set the GitHub repository variable TABLEOS_DEFAULT_SERVER_URL to https://tableos-abc-el.a.run.app');
    // Secrets go through stdin, never as arguments; the DB password is masked in output.
    const secret = t.calls.find((c) => c.args[0] === 'secrets' && c.args[1] === 'create')!;
    expect(secret.input).toMatch(/^postgres:\/\/tableos:[0-9a-f]{48}@localhost\/app\?host=\/cloudsql\/p1:asia-south1:tableos-db$/);
    expect(t.text()).not.toContain(secret.input!.split(':')[2].split('@')[0]);
    // The key that signs the Windows apps' feature snapshots is generated like the auth secret and given to the service.
    const featureKey = t.calls.find((c) => c.args.slice(0, 3).join(' ') === 'secrets create tableos-feature-signing-key')!;
    expect(featureKey.input).toMatch(/^[0-9a-f]{64}$/);
    expect(t.calls.map((c) => c.args.join(' ')).find((c) => /^run deploy tableos /.test(c))).toContain('FEATURE_SIGNING_KEY=tableos-feature-signing-key:latest');
  });

  it('update keeps settings added by hand (SMTP_URL, MAIL_FROM) on the service', async () => {
    const t = io({ exists: true });
    expect(await main(['update', '--project', 'p1', '--apply'], t.io)).toBe(0);
    const deploy = t.calls.map((c) => c.args.join(' ')).find((c) => /^run deploy tableos /.test(c))!;
    expect(deploy).toContain('--update-secrets=');
    expect(deploy).toContain('--update-env-vars=NODE_ENV=production');
    expect(deploy).not.toMatch(/--set-(secrets|env-vars)=/);
  });

  it('requires --admin-email with --apply', async () => {
    const t = io();
    expect(await main([...BASE, '--apply'], t.io)).toBe(2);
    expect(t.text()).toContain('Missing --admin-email.');
    expect(t.calls).toEqual([]);
  });

  it('fails with exit 1 when smoke checks fail', async () => {
    const t = io({ exists: true, smokeOk: false });
    expect(await main([...BASE, '--apply', '--admin-email', 'a@b.co'], t.io)).toBe(1);
    expect(t.text()).toContain('FAIL');
    expect(t.text()).not.toContain('TableOS is live');
  });

  it('stops at the first failing gcloud command', async () => {
    const t = io();
    t.io.run = (cmd: Cmd) => {
      t.calls.push(cmd);
      if (cmd.args[0] === 'sql' && cmd.args[2] === 'create') return { code: 1, stdout: '', stderr: 'quota exceeded' };
      return /\b(describe|list)\b/.test(cmd.args.join(' ')) ? { code: 1, stdout: '', stderr: 'NOT_FOUND' } : { code: 0, stdout: '', stderr: '' };
    };
    expect(await main([...BASE, '--apply', '--admin-email', 'a@b.co'], t.io)).toBe(1);
    expect(t.text()).toContain('quota exceeded');
    expect(t.calls.some((c) => c.args[0] === 'run')).toBe(false);
  });

  it('teardown keeps the project and needs a matching confirm', async () => {
    const t = io({ exists: true });
    expect(await main(['teardown', '--project', 'p1', '--apply', '--confirm', 'other'], t.io)).toBe(2);
    expect(await main(['teardown', '--project', 'p1', '--apply', '--confirm', 'p1'], t.io)).toBe(0);
    const dels = t.calls.filter((c) => c.args.includes('delete')).map((c) => c.args.slice(0, 2).join(' '));
    expect(dels).toEqual(['run services', 'run jobs', 'scheduler jobs', 'run jobs', 'sql instances', 'secrets delete', 'secrets delete', 'secrets delete', 'secrets delete', 'artifacts repositories']);
    const cmds = t.calls.map((c) => c.args.join(' '));
    const exportAt = cmds.findIndex((c) => /^sql export sql tableos-db gs:\/\/p1-tableos-backups\/final\/app-\d{14}\.sql\.gz --database=app/.test(c));
    expect(exportAt).toBeGreaterThan(-1);
    expect(exportAt).toBeLessThan(cmds.findIndex((c) => c.startsWith('sql instances delete')));
    expect(cmds.find((c) => c.startsWith('sql instances delete'))).toContain('--enable-final-backup --final-backup-retention-days=365');
    expect(cmds.some((c) => c.includes('storage buckets delete'))).toBe(false);
  });

  it('teardown deletes nothing when the final export fails', async () => {
    const t = io({ exists: true });
    const run = t.io.run;
    t.io.run = (cmd: Cmd) => (cmd.args[0] === 'sql' && cmd.args[1] === 'export' ? (t.calls.push(cmd), { code: 1, stdout: '', stderr: 'bucket not found' }) : run(cmd));
    expect(await main(['teardown', '--project', 'p1', '--apply', '--confirm', 'p1'], t.io)).toBe(1);
    expect(t.text()).toContain('The final export failed, so nothing was deleted.');
    expect(t.calls.some((c) => c.args.includes('delete'))).toBe(false);
  });

  it('creates backups: 30 kept, point-in-time recovery, off-site bucket in a second region, nightly job and schedule', async () => {
    const t = io();
    expect(await main([...BASE, '--apply', '--admin-email', 'a@b.co'], t.io)).toBe(0);
    const cmds = t.calls.map((c) => c.args.join(' '));
    const sql = cmds.find((c) => c.startsWith('sql instances create'))!;
    expect(sql).toContain('--retained-backups-count=30 --enable-point-in-time-recovery --retained-transaction-log-days=7');
    const bucket = t.calls.find((c) => c.args.slice(0, 3).join(' ') === 'storage buckets create')!;
    expect(bucket.args).toEqual(expect.arrayContaining(['gs://p1-tableos-backups', '--location=asia-south2', '--public-access-prevention', '--retention-period=35d']));
    expect(JSON.parse(bucket.input!).rule[0].condition).toEqual({ age: 36, matchesPrefix: ['daily/'] });
    expect(cmds.some((c) => c.startsWith('storage buckets add-iam-policy-binding gs://p1-tableos-backups') && c.includes('roles/storage.objectAdmin'))).toBe(true);
    const job = cmds.find((c) => c.startsWith('run jobs deploy tableos-backup'))!;
    expect(job).toContain('--args=dist/ops/db-jobs.js,nightly');
    expect(job).toContain('BACKUP_BUCKET=p1-tableos-backups');
    expect(job).not.toMatch(/BETTER_AUTH_SECRET|tableos-auth-secret/);
    expect(cmds.find((c) => c.startsWith('scheduler jobs create http tableos-nightly-backup'))).toContain('--schedule=30 22 * * *');
  });

  it('update brings an older deployment\'s backups in line', async () => {
    const t = io({ exists: true });
    expect(await main(['update', '--project', 'p1', '--apply'], t.io)).toBe(0);
    const cmds = t.calls.map((c) => c.args.join(' '));
    expect(cmds.some((c) => c.startsWith('sql instances patch tableos-db --backup-start-time=21:30 --retained-backups-count=30 --enable-point-in-time-recovery'))).toBe(true);
    expect(cmds.some((c) => c.startsWith('run jobs deploy tableos-backup'))).toBe(true);
    expect(cmds.some((c) => c.startsWith('storage buckets create'))).toBe(false);
  });

  it('creates an email alert channel and the database, error and backup alert policies', async () => {
    const t = io();
    expect(await main([...BASE, '--apply', '--admin-email', 'a@b.co'], t.io)).toBe(0);
    const cmds = t.calls.map((c) => c.args.join(' '));
    expect(cmds.some((c) => c.startsWith('beta monitoring channels create') && c.includes('email_address=a@b.co'))).toBe(true);
    const policies = cmds.filter((c) => c.startsWith('alpha monitoring policies create'));
    expect(policies.map((c) => /"displayName":"TableOS: ([^"]+)"/.exec(c)![1])).toEqual([
      'database CPU over 80 %', 'database connections over 80 %', 'database storage over 80 %', 'server errors (5xx)', 'nightly backup job failed',
    ]);
    // Alerts exist before the service is deployed.
    expect(cmds.findIndex((c) => c.startsWith('alpha monitoring policies create'))).toBeLessThan(cmds.findIndex((c) => /^run deploy tableos /.test(c)));
  });

  it('rotates database passwords: plan by default, secrets by stdin, password masked', async () => {
    const plan = io();
    expect(await main(['rotate-db-password', '--project', 'p1'], plan.io)).toBe(0);
    expect(plan.calls).toEqual([]);
    expect(plan.text()).toContain('--password=****');
    const t = io();
    expect(await main(['rotate-db-password', '--project', 'p1', '--apply'], t.io)).toBe(0);
    const cmds = t.calls.map((c) => c.args.join(' '));
    const at = (re: RegExp) => cmds.findIndex((c) => re.test(c));
    expect(at(/^secrets versions add tableos-database-url/)).toBeLessThan(at(/^sql users set-password tableos/));
    expect(at(/^sql users set-password/)).toBeLessThan(at(/^run jobs execute tableos-migrate/));
    expect(at(/^run jobs execute/)).toBeLessThan(at(/^run services update tableos /));
    const owner = t.calls.find((c) => c.args.join(' ').startsWith('secrets versions add tableos-database-url'))!;
    const pass = /tableos:([0-9a-f]{48})@/.exec(owner.input!)![1];
    expect(cmds.find((c) => c.startsWith('sql users set-password'))).toContain(`--password=${pass}`);
    expect(t.text()).not.toContain(pass);
    const app = t.calls.find((c) => c.args.join(' ').startsWith('secrets versions add tableos-app-database-url'))!;
    expect(app.input).toMatch(/^postgres:\/\/tableos_app:[0-9a-f]{48}@/);
  });

  it('rejects unknown commands with usage', async () => {
    const t = io();
    expect(await main(['deploy'], t.io)).toBe(2);
    expect(t.text()).toContain('Usage:');
  });
});
