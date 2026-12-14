import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link, Navigate } from 'react-router';
import { formatPaise } from '../../shared/money.ts';
import { ApiError, del, get, patch, post, errorText } from '../api.ts';
import { Banner, Field, Icon, Loading, EmptyState } from '../components/ui.tsx';
import { usePos } from './session.tsx';
import { StockAlert } from './StockAlert.tsx';

export interface TableRow {
  id: string;
  label: string;
  code: string;
  seats: number;
  status: 'free' | 'occupied' | 'billed';
  openedAt: string | null;
  amountPaise: number;
}

const STATUS = {
  free: { label: 'Free', chip: 'free', icon: 'check_circle', card: 'f' },
  occupied: { label: 'Occupied', chip: 'busy', icon: 'timer', card: 'o' },
  billed: { label: 'Billed', chip: 'billed', icon: 'receipt', card: 'b' },
} as const;

const message = errorText;

export function TablesPage() {
  const { can, me, feature } = usePos();
  // Levels without tables take orders by number instead (spec section 8).
  const tablesOn = feature('tables_move_and_merge').on;
  const owner = can('tables.manage');
  // QR codes carry the public web address, so they are downloaded in the browser POS, not the Windows app.
  const qrDownloads = owner && me?.app !== 'hub';
  const [tables, setTables] = useState<TableRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<TableRow | null>(null);
  const [find, setFind] = useState('');
  const [managing, setManaging] = useState(false);
  const [bulk, setBulk] = useState(false);

  const load = useCallback(async () => {
    try {
      setTables((await get<{ tables: TableRow[] }>('/api/tables')).tables);
      setLoaded(true);
    } catch (e) {
      setError(message(e, 'Could not load tables.'));
    }
  }, []);
  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 15_000);
    return () => window.clearInterval(t);
  }, [load]);

  const done = async (msg: string) => {
    setNote(msg);
    setError('');
    setAdding(false);
    setBulk(false);
    setEditing(null);
    await load();
  };

  const count = (s: TableRow['status']) => tables.filter((t) => t.status === s).length;
  const shown = find.trim() ? tables.filter((t) => t.label.toLowerCase().includes(find.trim().toLowerCase())) : tables;

  if (!tablesOn) return <Navigate to="/orders" replace />;

  return (
    <div className="stack">
      <div className="row toolbar">
        <div>
          <h1 className="page-title">Tables</h1>
          {me?.outlet && me.staff ? (
            <p className="muted subtitle">
              {me.outlet.code} · {me.outlet.name} · {me.staff.name} ({me.staff.role[0].toUpperCase() + me.staff.role.slice(1)})
            </p>
          ) : null}
        </div>
        <div className="actions">
          <div className="field inline">
            <label htmlFor="find-table">Find table</label>
            <input id="find-table" placeholder="T12" value={find} onChange={(e) => setFind(e.target.value)} />
          </div>
          {owner ? (
            <button className="btn" aria-pressed={managing} onClick={() => setManaging(!managing)}>
              <Icon name="edit" />
              {managing ? 'Done' : 'Manage tables'}
            </button>
          ) : null}
          {owner ? (
            <button className="btn primary" onClick={() => { setEditing(null); setAdding(!adding); }}>
              <Icon name="add" />
              Add table
            </button>
          ) : null}
        </div>
      </div>
      <div className="actions" aria-label="Table counts">
        {(['free', 'occupied', 'billed'] as const).map((s) => (
          <span key={s} className={`chip ${STATUS[s].chip}`}>
            <Icon name={STATUS[s].icon} />
            {STATUS[s].label} {count(s)}
          </span>
        ))}
      </div>
      <StockAlert />
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {error ? <Banner kind="error">{error}</Banner> : null}
      {owner && managing ? (
        <div className="actions">
          <button className="btn" aria-expanded={bulk} onClick={() => setBulk(!bulk)}>
            <Icon name="library_add" />
            Add many tables
          </button>
          {qrDownloads && tables.length ? (
            <a className="btn" href="/api/tables/qr-sheet.pdf" download="table-qr-codes.pdf">
              <Icon name="qr_code_2" />
              Print all QR codes (PDF)
            </a>
          ) : null}
        </div>
      ) : null}
      {bulk ? <BulkTablesForm onDone={done} onCancel={() => setBulk(false)} /> : null}
      {adding || editing ? <TableForm table={editing} onDone={done} onCancel={() => { setAdding(false); setEditing(null); }} /> : null}
      {!loaded && !error ? <Loading label="Loading tables…" /> : null}
      {loaded && !tables.length ? (
        <EmptyState icon="table_restaurant">No tables yet. {owner ? 'Add your first table.' : 'Ask the owner to add tables.'}</EmptyState>
      ) : null}
      <div className="table-grid">
        {shown.map((t) => (
          <article key={t.id} className={`card t ${STATUS[t.status].card}`} aria-label={`Table ${t.label}`}>
            <div className="row">
              <Link className="t-link" to={`/tables/${t.id}`} aria-label={`Open table ${t.label}`}>
                <b>{t.label}</b>
              </Link>
              <span className={`chip ${STATUS[t.status].chip}`}>
                <Icon name={STATUS[t.status].icon} />
                {STATUS[t.status].label}
              </span>
            </div>
            <div className="muted">
              {t.openedAt ? `Seated ${since(t.openedAt)}` : `${t.seats} seats`}
            </div>
            <div className={`m${t.status === 'free' ? ' muted' : ''}`}>{t.status === 'free' ? '—' : formatPaise(t.amountPaise)}</div>
            <div className="muted small code">{t.code}</div>
            {owner && managing ? (
              <div className="actions">
                <button className="btn small" onClick={() => { setAdding(false); setEditing(t); }} aria-label={`Edit table ${t.label}`}>
                  Edit
                </button>
                <DeleteButton table={t} onDone={done} onError={setError} />
                {qrDownloads ? (
                  <>
                    <a className="btn small" href={`/api/tables/${t.id}/qr.svg`} download={`table-${t.code}.svg`} aria-label={`SVG QR code for ${t.label}`}>
                      <Icon name="qr_code_2" /> SVG
                    </a>
                    <a className="btn small" href={`/api/tables/${t.id}/qr.png`} download={`table-${t.code}.png`} aria-label={`PNG QR code for ${t.label}`}>
                      <Icon name="qr_code_2" /> PNG
                    </a>
                  </>
                ) : null}
              </div>
            ) : null}
          </article>
        ))}
      </div>
    </div>
  );
}

function since(iso: string) {
  const min = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60000));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`;
}

function DeleteButton({ table, onDone, onError }: { table: TableRow; onDone: (m: string) => Promise<void>; onError: (m: string) => void }) {
  const [sure, setSure] = useState(false);
  async function go() {
    if (!sure) {
      setSure(true);
      return;
    }
    setSure(false);
    try {
      await onDone((await del(`/api/tables/${table.id}`)).message);
    } catch (e) {
      onError(message(e, 'Could not delete.'));
    }
  }
  return (
    <button className="btn small danger" onClick={go} onBlur={() => setSure(false)} aria-label={sure ? `Confirm delete table ${table.label}` : `Delete table ${table.label}`}>
      {sure ? 'Confirm delete' : 'Delete'}
    </button>
  );
}

function TableForm({ table, onDone, onCancel }: { table: TableRow | null; onDone: (m: string) => Promise<void>; onCancel: () => void }) {
  const [label, setLabel] = useState(table?.label ?? '');
  const [seats, setSeats] = useState(String(table?.seats ?? 4));
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  async function submit(e: FormEvent) {
    e.preventDefault();
    const n = Number(seats);
    const body = { label: label.trim(), seats: Number.isInteger(n) ? n : -1 };
    try {
      const r = table ? await patch(`/api/tables/${table.id}`, body) : await post('/api/tables', body);
      await onDone(r.message === 'Saved.' ? `Table ${r.table.label} saved.` : r.message);
    } catch (err) {
      if (err instanceof ApiError && Object.keys(err.fields).length) setFields(err.fields);
      else if (err instanceof ApiError && err.status === 409) setFields({ label: err.message });
      else setError(message(err, 'Could not save.'));
    }
  }
  return (
    <form className="card pad stack" onSubmit={submit} aria-label={table ? `Edit table ${table.label}` : 'Add table'}>
      <b>{table ? `Edit table ${table.label}` : 'Add table'}</b>
      {error ? <Banner kind="error">{error}</Banner> : null}
      <div className="g2">
        <Field
          label="Table label"
          value={label}
          maxLength={10}
          onChange={(e) => setLabel(e.target.value)}
          error={fields.label}
          hint={table ? `The code stays ${table.code}, so printed QR codes keep working.` : 'Letters, digits or -, up to 10. The table code is fixed when the table is created.'}
          autoFocus
        />
        <Field label="Seats" inputMode="numeric" value={seats} onChange={(e) => setSeats(e.target.value)} error={fields.seats} />
      </div>
      <div className="actions">
        <button className="btn primary" type="submit">{table ? 'Save table' : 'Add table'}</button>
        <button className="btn" type="button" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

/** Many tables at once: "T1-T20, F1, P1-P4" with the seats for all of them. */
function BulkTablesForm({ onDone, onCancel }: { onDone: (msg: string) => Promise<void>; onCancel: () => void }) {
  const [ranges, setRanges] = useState('');
  const [seats, setSeats] = useState('4');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setFields({});
    setError('');
    try {
      await onDone((await post<{ message: string }>('/api/tables/bulk', { ranges, seats: Number(seats) })).message);
    } catch (err) {
      if (err instanceof ApiError && Object.keys(err.fields).length) setFields(err.fields);
      else setError(message(err, 'Could not add the tables.'));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="card pad stack" onSubmit={submit} aria-label="Add many tables" noValidate>
      <b>Add many tables</b>
      {error ? <Banner kind="error">{error}</Banner> : null}
      <div className="g2">
        <Field label="Tables" value={ranges} onChange={(e) => setRanges(e.target.value)} error={fields.ranges} hint="Ranges and names, like T1-T20, F1, P1-P4. Up to 200." autoFocus />
        <Field label="Seats at each" type="number" inputMode="numeric" min={1} max={30} value={seats} onChange={(e) => setSeats(e.target.value)} error={fields.seats} />
      </div>
      <div className="actions">
        <button className="btn primary" type="submit" disabled={busy}>Add tables</button>
        <button className="btn" type="button" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}
