import { useCallback, useEffect, useState } from 'react';
import { ApiError, del, errorText, get, put } from '../api.ts';
import { Banner, Field, Loading, SelectField } from '../components/ui.tsx';
import { AdminNav, isSuper, useAdmin } from './Restaurants.tsx';

/** /admin/updates: staged rollout of Windows app versions (Wave 0 task 0.6). Super admins change; everyone reads. */

interface Rollout { version: string; percent: number; paused: boolean; note: string; changedBy: string; changedAt: string }
interface RingRow { restaurantId: string; restaurantName: string; ring: 'early' | 'hold'; reason: string; changedBy: string; changedAt: string }
interface View { rollouts: Rollout[]; rings: RingRow[]; apps: { version: string; count: number }[] }

const fieldsOf = (e: unknown) => (e instanceof ApiError ? e.fields : {});
const day = (iso: string) => new Date(iso).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' });
const STEPS = [0, 10, 25, 50, 100];

function RolloutForm({ initial, onSaved }: { initial?: Rollout; onSaved: (m: string) => Promise<void> }) {
  const [f, setF] = useState({ version: initial?.version ?? '', percent: String(initial?.percent ?? 10), paused: initial?.paused ?? false, note: initial?.note ?? '' });
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  async function save() {
    try {
      const r = await put<{ message: string }>(`/api/admin/hub-updates/${encodeURIComponent(f.version.trim())}`, { percent: Number(f.percent), paused: f.paused, note: f.note });
      setFields({});
      setError('');
      await onSaved(r.message);
    } catch (e) {
      setFields(fieldsOf(e));
      if (!Object.keys(fieldsOf(e)).length) setError(errorText(e, 'That did not save.'));
    }
  }
  return (
    <div className="stack price-form">
      {error ? <Banner kind="error">{error}</Banner> : null}
      {!initial ? <Field label="Version" value={f.version} placeholder="For example 1.1.0" onChange={(e) => setF({ ...f, version: e.target.value })} error={fields.version} /> : null}
      <SelectField label="Offer it to" value={f.percent} onChange={(e) => setF({ ...f, percent: e.target.value })} error={fields.percent}
        options={STEPS.map((p) => ({ value: String(p), label: p === 0 ? 'Early restaurants only' : p === 100 ? 'Every restaurant' : `${p}% of restaurants` }))} />
      <SelectField label="State" value={f.paused ? 'paused' : 'running'} onChange={(e) => setF({ ...f, paused: e.target.value === 'paused' })} error={fields.paused}
        options={[{ value: 'running', label: 'Running' }, { value: 'paused', label: 'Paused for everyone' }]} />
      <Field label="Note (optional)" value={f.note} maxLength={500} onChange={(e) => setF({ ...f, note: e.target.value })} error={fields.note} />
      <div className="actions"><button className="btn primary" type="button" onClick={() => void save()}>Save rollout</button></div>
    </div>
  );
}

function AdminUpdates() {
  const me = useAdmin();
  const canEdit = isSuper(me);
  const [v, setV] = useState<View | null>(null);
  const [restaurants, setRestaurants] = useState<{ id: string; name: string }[]>([]);
  const [editing, setEditing] = useState('');
  const [ring, setRing] = useState({ restaurantId: '', ring: 'early', reason: '' });
  const [ringFields, setRingFields] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try {
      setV(await get<View>('/api/admin/hub-updates'));
    } catch (e) {
      setError(errorText(e, 'Could not load updates.'));
    }
  }, []);
  useEffect(() => {
    void load();
    void get<{ restaurants: { id: string; name: string }[] }>('/api/admin/restaurants').then((r) => setRestaurants(r.restaurants)).catch(() => {});
  }, [load]);
  const saved = async (m: string) => {
    setNote(m);
    setEditing('');
    await load();
  };
  async function remove(version: string) {
    try {
      await saved((await del<{ message: string }>(`/api/admin/hub-updates/${encodeURIComponent(version)}`)).message);
    } catch (e) {
      setError(errorText(e, 'That did not work.'));
    }
  }
  async function saveRing(restaurantId: string, r: string, reason: string) {
    try {
      const out = await put<{ message: string }>(`/api/admin/restaurants/${restaurantId}/update-ring`, { ring: r, reason });
      setRingFields({});
      setRing({ restaurantId: '', ring: 'early', reason: '' });
      await saved(out.message);
    } catch (e) {
      setRingFields(fieldsOf(e));
      if (!Object.keys(fieldsOf(e)).length) setError(errorText(e, 'That did not work.'));
    }
  }
  return (
    <div className="stack">
      <AdminNav />
      <h1 className="page-title">Windows app updates</h1>
      <p className="muted" style={{ margin: 0 }}>
        A new version reaches restaurants in stages. Start it with the early restaurants, then raise the share. Windows apps pick up a change at their
        next sync and install only when the outlet is quiet. Pause a version to stop it everywhere that has not installed it yet.
      </p>
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {error ? <Banner kind="error">{error}</Banner> : null}
      {!v ? <Loading /> : (
        <>
          <section className="card pad stack" aria-label="Rollouts">
            <h2>Rollouts</h2>
            {v.rollouts.length ? (
              <table className="data">
                <thead><tr><th>Version</th><th>Offered to</th><th>Changed</th><th><span className="sr-only">Actions</span></th></tr></thead>
                <tbody>
                  {v.rollouts.map((r) => (
                    <tr key={r.version}>
                      <td>{r.version}{r.note ? <span className="muted hint"> {r.note}</span> : null}</td>
                      <td>{r.paused ? <span className="chip billed">Paused</span> : r.percent === 100 ? 'Every restaurant' : r.percent === 0 ? 'Early restaurants only' : `${r.percent}%`}</td>
                      <td>{day(r.changedAt)} · {r.changedBy}</td>
                      <td className="num">
                        {canEdit ? (
                          <span className="actions">
                            <button className="btn small" type="button" onClick={() => setEditing(editing === r.version ? '' : r.version)}>Change<span className="sr-only"> {r.version}</span></button>
                            <button className="btn small danger" type="button" onClick={() => void remove(r.version)}>Remove<span className="sr-only"> {r.version}</span></button>
                          </span>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : <p className="muted">No rollouts yet. Windows apps stay on the version they have.</p>}
            {editing && canEdit ? <RolloutForm key={editing} initial={v.rollouts.find((r) => r.version === editing)} onSaved={saved} /> : null}
            {canEdit && !editing ? (
              <details>
                <summary>Start a rollout</summary>
                <RolloutForm onSaved={saved} />
              </details>
            ) : null}
          </section>

          <section className="card pad stack" aria-label="Early and held restaurants">
            <h2>Early and held restaurants</h2>
            {v.rings.length ? (
              <ul className="feature-list">
                {v.rings.map((g) => (
                  <li key={g.restaurantId}>
                    <div className="row">
                      <span>
                        <span className={`chip ${g.ring === 'hold' ? 'billed' : 'free'}`}>{g.ring === 'hold' ? 'On hold' : 'Early'}</span> {g.restaurantName}
                        <span className="muted hint">{g.reason} · {g.changedBy} · {day(g.changedAt)}</span>
                      </span>
                      {canEdit ? <button className="btn small" type="button" onClick={() => void saveRing(g.restaurantId, 'standard', '')}>Back to normal<span className="sr-only"> {g.restaurantName}</span></button> : null}
                    </div>
                  </li>
                ))}
              </ul>
            ) : <p className="muted">Every restaurant gets updates in the normal order.</p>}
            {canEdit ? (
              <div className="stack price-form">
                <SelectField label="Restaurant" value={ring.restaurantId} onChange={(e) => setRing({ ...ring, restaurantId: e.target.value })}
                  options={[{ value: '', label: 'Choose' }, ...restaurants.map((r) => ({ value: r.id, label: r.name }))]} />
                <SelectField label="Updates" value={ring.ring} onChange={(e) => setRing({ ...ring, ring: e.target.value })} error={ringFields.ring}
                  options={[{ value: 'early', label: 'Early: every rollout that is running' }, { value: 'hold', label: 'On hold: no updates' }]} />
                <Field label="Why" value={ring.reason} maxLength={500} onChange={(e) => setRing({ ...ring, reason: e.target.value })} error={ringFields.reason} />
                <div className="actions">
                  <button className="btn" type="button" disabled={!ring.restaurantId} onClick={() => void saveRing(ring.restaurantId, ring.ring, ring.reason)}>Save</button>
                </div>
              </div>
            ) : null}
          </section>

          <section className="card pad stack" aria-label="Windows apps by version">
            <h2>Windows apps by version</h2>
            {v.apps.length ? (
              <table className="data">
                <thead><tr><th>Version</th><th className="num">Billing PCs</th></tr></thead>
                <tbody>{v.apps.map((a) => <tr key={a.version}><td>{a.version}</td><td className="num">{a.count}</td></tr>)}</tbody>
              </table>
            ) : <p className="muted">No Windows app has reported in yet.</p>}
          </section>
        </>
      )}
    </div>
  );
}
export const AdminUpdatesPage = AdminUpdates;
