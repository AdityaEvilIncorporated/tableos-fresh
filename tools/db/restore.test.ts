import { describe, expect, it } from 'vitest';
import type { Cmd } from '../go-live/resources.ts';
import { main, pitrTime } from './restore.ts';

function io(stdout = '') {
  const calls: Cmd[] = [];
  const out: string[] = [];
  return {
    calls,
    text: () => out.join('\n'),
    io: { log: (s: string) => out.push(s), run: (c: Cmd) => (calls.push(c), { code: 0, stdout, stderr: '' }) },
  };
}
const RID = '11111111-2222-3333-4444-555555555555';

describe('db:restore', () => {
  it('prints a plan and runs nothing without --apply', () => {
    const t = io();
    expect(main(['--project', 'p1', '--pitr', new Date(Date.now() - 3600_000).toISOString()], t.io)).toBe(0);
    expect(t.calls).toEqual([]);
    expect(t.text()).toMatch(/sql instances clone tableos-db tableos-db-r\d{12} --point-in-time=\S+Z --project p1/);
    expect(t.text()).toContain('Plan only. Nothing was changed.');
  });

  it('refuses point-in-time outside the 7 days of logs or in the future', () => {
    expect(() => pitrTime(new Date(Date.now() - 8 * 86400_000).toISOString())).toThrow(/reaches back 7 days/);
    expect(() => pitrTime(new Date(Date.now() + 60_000).toISOString())).toThrow(/future/);
    expect(pitrTime('2026-12-13T10:00:00+05:30', new Date('2026-12-13T06:00:00Z'))).toBe('2026-12-13T04:30:00Z');
  });

  it('one restaurant: clones, runs the restore job against the clone (merge by default), detaches it', () => {
    const t = io();
    expect(main(['--project', 'p1', '--restaurant', RID, '--pitr', new Date(Date.now() - 600_000).toISOString(), '--to-instance', 'c1', '--apply'], t.io)).toBe(0);
    const cmds = t.calls.map((c) => c.args.join(' '));
    expect(cmds[0]).toMatch(/^sql instances clone tableos-db c1 --point-in-time=/);
    expect(cmds[1]).toContain('--add-cloudsql-instances=p1:asia-south1:c1');
    expect(cmds[2]).toContain(`--args=dist/ops/db-jobs.js,restore-restaurant,${RID},c1,merge`);
    expect(cmds[3]).toContain('--remove-cloudsql-instances=p1:asia-south1:c1');
  });

  it('switch rewrites both database secrets through stdin and tells hubs to resend', () => {
    const t = io('postgres://tableos:pw@localhost/app?host=/cloudsql/p1:asia-south1:tableos-db\n');
    expect(main(['--project', 'p1', '--switch', 'tableos-db-r1', '--since', '2026-12-13T08:00:00Z', '--apply'], t.io)).toBe(0);
    const adds = t.calls.filter((c) => c.args.slice(0, 3).join(' ') === 'secrets versions add');
    expect(adds).toHaveLength(2);
    expect(adds[0].input).toBe('postgres://tableos:pw@localhost/app?host=/cloudsql/p1:asia-south1:tableos-db-r1');
    expect(t.text()).not.toContain(':pw@');
    const cmds = t.calls.map((c) => c.args.join(' '));
    expect(cmds.some((c) => c.includes('bump-epoch,2026-12-13T08:00:00.000Z'))).toBe(true);
    expect(cmds.some((c) => c.startsWith('sql instances patch tableos-db-r1') && c.includes('--enable-point-in-time-recovery'))).toBe(true);
  });

  it('never drops the production instance', () => {
    const t = io();
    expect(main(['--project', 'p1', '--drop', 'tableos-db', '--apply'], t.io)).toBe(2);
    expect(t.calls).toEqual([]);
  });
});
