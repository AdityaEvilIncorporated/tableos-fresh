import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ApiError, get, patch, post, errorText } from '../api.ts';
import { Banner, Field, Icon, Loading, TextAreaField } from '../components/ui.tsx';
import { usePos } from './session.tsx';
import { PERMISSIONS, PERMISSION_LABEL, STAFF_ROLE_NAMES, can, type StaffRole } from '../../core/permissions.ts';

interface Staff {
  id: string;
  name: string;
  role: StaffRole;
  active: boolean;
}

const ROLE_LABEL = STAFF_ROLE_NAMES;

export function StaffPage() {
  const { can } = usePos();
  const [staff, setStaff] = useState<Staff[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [form, setForm] = useState({ name: '', role: 'waiter', pin: '' });
  const [fields, setFields] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const [edit, setEdit] = useState({ name: '', role: 'waiter', pin: '' });

  const load = useCallback(async () => {
    try {
      setStaff((await get<{ staff: Staff[] }>('/api/staff')).staff);
      setLoaded(true);
      setError('');
    } catch (e) {
      setError(errorText(e, 'Could not load staff.'));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  async function add(e: FormEvent) {
    e.preventDefault();
    setNote('');
    try {
      const r = await post('/api/staff', form);
      setNote(r.message);
      setForm({ name: '', role: 'waiter', pin: '' });
      setFields({});
      await load();
    } catch (err) {
      if (err instanceof ApiError && Object.keys(err.fields).length) setFields(err.fields);
      else if (err instanceof ApiError && err.code === 'pin_taken') setFields({ pin: err.message });
      else setError(errorText(err, 'Could not add.'));
    }
  }

  async function save(s: Staff, body: Record<string, unknown>) {
    setNote('');
    try {
      await patch(`/api/staff/${s.id}`, body);
      setNote(`${s.name} saved.`);
      setEditing(null);
      setError('');
      await load();
    } catch (err) {
      setError(errorText(err, 'Could not save.'));
    }
  }

  if (!can('staff.manage')) {
    return <Banner kind="error">Only the owner can manage staff.</Banner>;
  }

  return (
    <div className="stack">
      <h1 className="page-title">Staff</h1>
      {error ? <Banner kind="error">{error}</Banner> : null}
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {!loaded && !error ? <Loading label="Loading staff…" /> : null}
      <section className="card" style={{ padding: 'var(--s4)', overflowX: 'auto' }} tabIndex={0} aria-label="Staff list">
        <table className="tbl">
          <thead>
            <tr>
              <th>Name</th>
              <th>Role</th>
              <th className="hide-sm">Status</th>
              <th>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {staff.map((s) =>
              editing === s.id ? (
                <tr key={s.id}>
                  <td colSpan={4}>
                    <form
                      className="actions"
                      style={{ alignItems: 'flex-end' }}
                      onSubmit={(e) => {
                        e.preventDefault();
                        const body: Record<string, unknown> = { name: edit.name };
                        if (s.role !== 'owner') body.role = edit.role;
                        if (edit.pin) body.pin = edit.pin;
                        void save(s, body);
                      }}
                    >
                      <Field label="Name" value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} />
                      {s.role !== 'owner' ? (
                        <div className="field">
                          <label htmlFor={`role-${s.id}`}>Role</label>
                          <select id={`role-${s.id}`} value={edit.role} onChange={(e) => setEdit({ ...edit, role: e.target.value })}>
                            <option value="manager">Manager</option>
                            <option value="cashier">Cashier</option>
                            <option value="waiter">Waiter</option>
                            <option value="kitchen">Kitchen</option>
                          </select>
                        </div>
                      ) : null}
                      <Field label="New PIN (optional)" type="password" inputMode="numeric" maxLength={4} value={edit.pin} onChange={(e) => setEdit({ ...edit, pin: e.target.value.replace(/\D/g, '') })} />
                      <button className="btn primary">Save</button>
                      <button type="button" className="btn" onClick={() => setEditing(null)}>
                        Cancel
                      </button>
                    </form>
                  </td>
                </tr>
              ) : (
                <tr key={s.id}>
                  <td>{s.name}</td>
                  <td>{ROLE_LABEL[s.role]}</td>
                  <td className="hide-sm">
                    {s.active ? (
                      <span className="chip free">
                        <Icon name="check_circle" />
                        Active
                      </span>
                    ) : (
                      <span className="chip busy">
                        <Icon name="block" />
                        Inactive
                      </span>
                    )}
                  </td>
                  <td>
                    <div className="actions" style={{ justifyContent: 'flex-end' }}>
                      <button
                        className="btn"
                        onClick={() => {
                          setEditing(s.id);
                          setEdit({ name: s.name, role: s.role === 'owner' ? 'waiter' : s.role, pin: '' });
                        }}
                      >
                        Edit<span className="sr-only"> {s.name}</span>
                      </button>
                      {s.role !== 'owner' ? (
                        <button className={`btn${s.active ? ' danger' : ''}`} onClick={() => void save(s, { active: !s.active })}>
                          {s.active ? 'Deactivate' : 'Reactivate'}
                          <span className="sr-only"> {s.name}</span>
                        </button>
                      ) : null}
                    </div>
                  </td>
                </tr>
              ),
            )}
          </tbody>
        </table>
      </section>
      <section className="card" style={{ padding: 'var(--s4)' }}>
        <h2 style={{ marginTop: 0, fontSize: 'var(--fs-lg)' }}>Add staff</h2>
        <form className="actions" style={{ alignItems: 'flex-start' }} onSubmit={add} noValidate>
          <Field label="Name" value={form.name} error={fields.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <div className={`field${fields.role ? ' has-error' : ''}`}>
            <label htmlFor="new-role">Role</label>
            <select id="new-role" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
              <option value="manager">Manager</option>
              <option value="cashier">Cashier</option>
              <option value="waiter">Waiter</option>
              <option value="kitchen">Kitchen</option>
            </select>
          </div>
          <Field label="PIN (4 digits)" type="password" inputMode="numeric" maxLength={4} value={form.pin} error={fields.pin} onChange={(e) => setForm({ ...form, pin: e.target.value.replace(/\D/g, '') })} />
          <button className="btn primary" style={{ marginTop: 22 }}>
            <Icon name="person_add" /> Add staff
          </button>
        </form>
      </section>
      <BulkStaff onDone={load} />
      <RoleMatrix />
    </div>
  );
}

/** Several staff from "Name - role" lines; TableOS makes their PINs and shows them once, with a printable slip. */
function BulkStaff({ onDone }: { onDone: () => Promise<void> }) {
  const [lines, setLines] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<{ staff: { name: string; role: string; pin: string }[]; slip: string; message: string } | null>(null);
  useEffect(() => () => {
    if (made) URL.revokeObjectURL(made.slip);
  }, [made]);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const r = await post<{ staff: { name: string; role: string; pin: string }[]; slipPdf: string; message: string }>('/api/staff/bulk', { lines });
      const bytes = Uint8Array.from(atob(r.slipPdf), (ch) => ch.charCodeAt(0));
      setMade({ staff: r.staff, slip: URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' })), message: r.message });
      setLines('');
      await onDone();
    } catch (err) {
      setError(errorText(err, 'Could not add the staff.'));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="card stack" style={{ padding: 'var(--s4)' }} aria-label="Several staff at once">
      <h2 style={{ marginTop: 0, fontSize: 'var(--fs-lg)' }}>Several staff at once</h2>
      {error ? <Banner kind="error">{error}</Banner> : null}
      {made ? (
        <div className="stack" role="status">
          <Banner kind="warn">{made.message}</Banner>
          <table className="tbl">
            <thead>
              <tr><th scope="col">Name</th><th scope="col">Role</th><th scope="col">PIN</th></tr>
            </thead>
            <tbody>
              {made.staff.map((x) => (
                <tr key={x.name + x.pin}><td>{x.name}</td><td>{x.role}</td><td><b>{x.pin}</b></td></tr>
              ))}
            </tbody>
          </table>
          <div className="actions">
            <a className="btn primary" href={made.slip} download="staff-pins.pdf">
              <Icon name="print" /> Download PIN slips (PDF)
            </a>
            <button type="button" className="btn" onClick={() => setMade(null)}>I have noted the PINs</button>
          </div>
        </div>
      ) : (
        <form className="stack" onSubmit={submit} noValidate>
          <TextAreaField
            label="Staff list"
            rows={5}
            value={lines}
            onChange={(e) => setLines(e.target.value)}
            hint={'One person a line, like "Ravi - cashier". Roles: manager, cashier, waiter or kitchen.'}
          />
          <div>
            <button className="btn primary" disabled={busy}>
              <Icon name="group_add" /> Make PINs
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

const ROLES: StaffRole[] = ['waiter', 'cashier', 'manager', 'owner'];

/** What each role can do (fixed by TableOS; shown so the owner picks the right role). */
export function RoleMatrix() {
  return (
    <section className="card pad scroll-x" aria-labelledby="roles-title" tabIndex={0}>
      <h2 id="roles-title" style={{ marginTop: 0, fontSize: 'var(--fs-lg)' }}>What each role can do</h2>
      <table className="data perm" aria-label="Role permissions">
        <thead>
          <tr>
            <th>Action</th>
            {ROLES.map((r) => <th key={r} className="num">{ROLE_LABEL[r]}</th>)}
          </tr>
        </thead>
        <tbody>
          {PERMISSIONS.map((p) => (
            <tr key={p}>
              <td className="wrap">{PERMISSION_LABEL[p]}</td>
              {ROLES.map((r) => (
                <td key={r} className={`num${can(r, p) ? ' yes' : ''}`}>
                  {can(r, p) ? <><Icon name="check" /><span className="sr-only">Yes</span></> : <><span aria-hidden="true">–</span><span className="sr-only">No</span></>}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted" style={{ marginBottom: 0 }}>A cashier can still give a discount, void or refund when a manager or the owner enters their PIN to approve it.</p>
      <p className="muted" style={{ marginBottom: 0 }}>Kitchen staff only use the kitchen display: they start KOTs and mark them ready and served.</p>
    </section>
  );
}
