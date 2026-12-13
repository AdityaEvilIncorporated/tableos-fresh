import { useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import {
  FIELDS, FIELD_LABEL, GST_CHOICES, checkRows, guessMapping, headerKey, parseList, readCells, rowsFromTable,
  type CheckedRow, type DraftRow, type Mapping, type MenuField,
} from '../../shared/menu-rows.ts';
import { ApiError, errorText, get, post, postFile } from '../api.ts';
import { Banner, Icon, TextAreaField } from '../components/ui.tsx';

type Source = 'file' | 'paste' | 'list' | 'photo';
const SOURCES: { key: Source; label: string; hint: string }[] = [
  { key: 'file', label: 'A file (CSV or Excel)', hint: 'Any columns: you match them on the next step.' },
  { key: 'paste', label: 'Copied from a spreadsheet', hint: 'Select the cells in Excel or Google Sheets, copy, and paste here. Include the header row.' },
  { key: 'list', label: 'A typed list', hint: 'Like a food-app menu: a category on its own line, then lines like Paneer Butter Masala ₹280 or Dal Makhani (Half ₹150 / Full ₹260).' },
  { key: 'photo', label: 'A photo or PDF', hint: 'TableOS reads the items; you check every row before saving.' },
];
const MAPPING_KEY = 'tableos.importMappings';
const PHOTO_BANNER = 'These items were read from a photo. Check every name and price before saving.';

function savedMapping(header: string[]): Mapping | null {
  try {
    const all = JSON.parse(localStorage.getItem(MAPPING_KEY) ?? '{}') as Record<string, Mapping>;
    return all[headerKey(header)] ?? null;
  } catch {
    return null;
  }
}
function rememberMapping(header: string[], m: Mapping) {
  try {
    const all = JSON.parse(localStorage.getItem(MAPPING_KEY) ?? '{}') as Record<string, Mapping>;
    all[headerKey(header)] = m;
    localStorage.setItem(MAPPING_KEY, JSON.stringify(all));
  } catch {
    /* private mode: nothing to remember */
  }
}

/**
 * Fast menu import (docs/onboarding-plan.md 7.3): a file with any columns, cells pasted from a spreadsheet, a typed list
 * or a photo all end on one review screen. Nothing is saved until the rows have no problems; photo rows also need
 * "I checked every row".
 */
export function FastImport({ onDone, onCancel, scopeChoice }: {
  onDone: (msg: string) => Promise<void>;
  onCancel: () => void;
  /** With several outlets: where new categories go. */
  scopeChoice?: (value: 'outlet' | 'chain', onChange: (v: 'outlet' | 'chain') => void) => ReactNode;
}) {
  const ids = useId();
  const [source, setSource] = useState<Source>('file');
  const [text, setText] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [cells, setCells] = useState<string[][] | null>(null);
  const [mapping, setMapping] = useState<Mapping | null>(null);
  const [rows, setRows] = useState<DraftRow[] | null>(null);
  const [fromPhoto, setFromPhoto] = useState(false);
  const [checked, setChecked] = useState(false);
  const [scope, setScope] = useState<'outlet' | 'chain'>('outlet');
  const [photoOn, setPhotoOn] = useState<boolean | null>(null);
  const [photoNote, setPhotoNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    get<{ photo: boolean; photoNote: string }>('/api/menu/import/options')
      .then((r) => {
        setPhotoOn(r.photo);
        setPhotoNote(r.photoNote);
      })
      .catch(() => setPhotoOn(false));
  }, []);

  const review = useMemo(() => (rows ? checkRows(rows) : null), [rows]);

  function applyCells(c: string[][]) {
    if (c.length < 2) {
      setError('There are no menu rows under the header row.');
      return;
    }
    const m = savedMapping(c[0]) ?? guessMapping(c[0]);
    setCells(c);
    setMapping(m);
    setRows(rowsFromTable(c, m));
  }

  async function read(e: FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      if (source === 'paste') {
        if (!text.trim()) return setError('Paste the cells first.');
        applyCells(readCells(text));
      } else if (source === 'list') {
        if (!text.trim()) return setError('Paste or type the list first.');
        const r = parseList(text);
        if (!r.length) return setError('No items found. Put each item on its own line with its price.');
        setCells(null);
        setRows(r);
      } else if (!file) {
        return setError(source === 'photo' ? 'Choose a photo or PDF first.' : 'Choose a file first.');
      } else if (source === 'photo') {
        const r = await postFile<{ rows: CheckedRow[] }>('/api/menu/import/photo', file);
        setCells(null);
        setFromPhoto(true);
        setChecked(false);
        setRows(r.rows.map(({ issues: _i, ...x }) => x));
      } else if (/\.xlsx$/i.test(file.name)) {
        applyCells((await postFile<{ cells: string[][] }>('/api/menu/import/xlsx', file, 'application/octet-stream')).cells);
      } else {
        applyCells(readCells(await file.text()));
      }
    } catch (err) {
      setError(errorText(err, 'Could not read the menu.'));
    } finally {
      setBusy(false);
    }
  }

  function remap(f: MenuField, col: string) {
    if (!cells || !mapping) return;
    const m = { ...mapping, [f]: col === '' ? null : Number(col) };
    setMapping(m);
    rememberMapping(cells[0], m);
    setRows(rowsFromTable(cells, m));
  }

  const edit = (i: number, f: MenuField, v: string) => setRows((rs) => rs!.map((r, j) => (j === i ? { ...r, [f]: v } : r)));
  const removeRow = (i: number) => setRows((rs) => rs!.filter((_, j) => j !== i));

  async function save() {
    if (!review) return;
    setBusy(true);
    setError('');
    try {
      const r = await post<{ message: string }>('/api/menu/import/rows', {
        rows: review.rows.map(({ issues: _i, ...x }) => x), source: fromPhoto ? 'photo' : source, checked, scope,
      });
      await onDone(r.message);
    } catch (err) {
      setError(errorText(err, 'Could not save the menu.'));
      if (err instanceof ApiError && err.status === 0) return;
    } finally {
      setBusy(false);
    }
  }

  function startOver() {
    setRows(null);
    setCells(null);
    setMapping(null);
    setFromPhoto(false);
    setChecked(false);
    setError('');
  }

  if (review && rows) {
    const canSave = review.rows.length > 0 && review.errors === 0 && (!fromPhoto || checked);
    return (
      <section className="card pad stack" aria-label="Check the menu">
        <div className="row">
          <h2 className="section-title">Check the menu</h2>
          <span className="muted small">
            {review.rows.length} {review.rows.length === 1 ? 'row' : 'rows'}
            {review.errors ? `, ${review.errors} to fix` : ''}
            {review.warnings ? `, ${review.warnings} to check` : ''}
          </span>
        </div>
        {fromPhoto ? <Banner kind="warn">{PHOTO_BANNER}</Banner> : null}
        {error ? <Banner kind="error">{error}</Banner> : null}
        {cells && mapping ? (
          <fieldset className="map-cols">
            <legend>Match your columns</legend>
            <div className="map-grid">
              {FIELDS.map((f) => (
                <div className="field" key={f}>
                  <label htmlFor={`${ids}-map-${f}`}>{FIELD_LABEL[f]}</label>
                  <select id={`${ids}-map-${f}`} value={mapping[f] ?? ''} onChange={(e) => remap(f, e.target.value)}>
                    <option value="">(none)</option>
                    {cells[0].map((h, i) => (
                      <option key={i} value={i}>{h || `Column ${i + 1}`}</option>
                    ))}
                  </select>
                </div>
              ))}
            </div>
          </fieldset>
        ) : null}
        <ol className="review-rows">
          {review.rows.map((r, i) => {
            const bad = (f: MenuField) => r.issues.find((x) => x.field === f)?.level;
            const cls = (f: MenuField) => (bad(f) === 'error' ? 'bad' : bad(f) === 'warn' ? 'check' : undefined);
            return (
              <li key={i} className={r.issues.some((x) => x.level === 'error') ? 'has-error' : r.issues.length ? 'has-warn' : undefined}>
                <span className="row-no" aria-hidden="true">{i + 1}</span>
                <input aria-label={`Category, row ${i + 1}`} className={cls('category')} value={r.category} onChange={(e) => edit(i, 'category', e.target.value)} />
                <input aria-label={`Item, row ${i + 1}`} className={cls('item')} value={r.item} onChange={(e) => edit(i, 'item', e.target.value)} />
                <input aria-label={`Variant, row ${i + 1}`} className={cls('variant')} value={r.variant} placeholder="Variant" onChange={(e) => edit(i, 'variant', e.target.value)} />
                <input aria-label={`Price, row ${i + 1}`} className={cls('price')} inputMode="decimal" value={r.price} onChange={(e) => edit(i, 'price', e.target.value)} />
                <select aria-label={`GST, row ${i + 1}`} className={cls('gst_rate')} value={r.gst_rate} onChange={(e) => edit(i, 'gst_rate', e.target.value)}>
                  {GST_CHOICES.includes(Number(r.gst_rate)) && /^\d+$/.test(r.gst_rate) ? null : <option value={r.gst_rate}>{r.gst_rate || '—'}</option>}
                  {GST_CHOICES.map((g) => (
                    <option key={g} value={String(g)}>{g}%</option>
                  ))}
                </select>
                <button type="button" className="btn icon" onClick={() => removeRow(i)} aria-label={`Remove row ${i + 1}`}>
                  <Icon name="delete" />
                </button>
                {r.issues.length ? (
                  <ul className="row-issues">
                    {r.issues.map((x, k) => (
                      <li key={k} className={x.level === 'error' ? 'err' : 'warn'}>
                        <Icon name={x.level === 'error' ? 'error' : 'warning'} /> {x.text}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </li>
            );
          })}
        </ol>
        {scopeChoice ? scopeChoice(scope, setScope) : null}
        {fromPhoto ? (
          <label className="radio">
            <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} /> I checked every row
          </label>
        ) : null}
        <div className="actions">
          <button className="btn primary" type="button" onClick={save} disabled={busy || !canSave}>
            Save menu
          </button>
          <button className="btn" type="button" onClick={startOver}>
            Start again
          </button>
          <button className="btn" type="button" onClick={onCancel}>
            Cancel
          </button>
        </div>
        {review.errors ? <p className="muted small">Fix the rows marked in red to save. Nothing is saved until every row is right.</p> : null}
      </section>
    );
  }

  const active = SOURCES.find((s) => s.key === source)!;
  return (
    <form className="card pad stack" onSubmit={read} aria-label="Fast import" noValidate>
      <h2 className="section-title">Fast import</h2>
      <fieldset className="prices">
        <legend>How do you have the menu?</legend>
        {SOURCES.map((s) => (
          <label className="radio" key={s.key}>
            <input
              type="radio"
              name={`${ids}-src`}
              checked={source === s.key}
              onChange={() => {
                setSource(s.key);
                setFile(null);
                setError('');
              }}
            />{' '}
            {s.label}
          </label>
        ))}
      </fieldset>
      <p className="muted small">{active.hint}</p>
      {error ? <Banner kind="error">{error}</Banner> : null}
      {source === 'file' ? (
        <>
          <div className="field">
            <label htmlFor={`${ids}-file`}>Menu file</label>
            <input id={`${ids}-file`} type="file" accept=".csv,.tsv,.txt,.xlsx,text/csv" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          </div>
          <p className="small">
            <a href="/api/menu/import/sample.csv" download>Sample CSV</a> · <a href="/api/menu/import/sample.xlsx" download>Sample Excel file</a>
          </p>
        </>
      ) : null}
      {source === 'paste' || source === 'list' ? (
        <TextAreaField
          label={source === 'paste' ? 'Pasted cells' : 'Menu list'}
          rows={8}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      ) : null}
      {source === 'photo' ? (
        photoOn === false ? (
          <Banner kind="warn">{photoNote || 'Photo import is not set up on this server. Paste or upload a file instead.'}</Banner>
        ) : (
          <div className="field">
            <label htmlFor={`${ids}-photo`}>Photo or PDF of the menu</label>
            <input id={`${ids}-photo`} type="file" accept="image/jpeg,image/png,image/webp,application/pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          </div>
        )
      ) : null}
      <div className="actions">
        <button className="btn primary" type="submit" disabled={busy || (source === 'photo' && photoOn === false)}>
          {busy ? 'Reading…' : 'Read menu'}
        </button>
        <button className="btn" type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
