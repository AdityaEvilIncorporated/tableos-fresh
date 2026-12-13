import { useEffect, useId, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { ApiError, get, post, errorText } from '../api.ts';
import { Banner, Field, Icon } from '../components/ui.tsx';

export interface OutletChoice {
  id: string;
  code: string;
  name: string;
  restaurantName: string;
  current: boolean;
  windowsApp: boolean;
}

/** Whether the current owner or manager can move this till to another outlet. */
/** `key` changes when the till's outlet or user changes (empty: not an owner or manager). */
export function useSwitchableOutlets(key: string) {
  const enabled = Boolean(key);
  const [outlets, setOutlets] = useState<OutletChoice[]>([]);
  useEffect(() => {
    if (!enabled) {
      setOutlets([]);
      return;
    }
    let stop = false;
    get<{ outlets: OutletChoice[] }>('/api/pos/outlets')
      .then((r) => !stop && setOutlets(r.outlets))
      .catch(() => !stop && setOutlets([]));
    return () => {
      stop = true;
    };
  }, [enabled, key]);
  return outlets;
}

/** Move this till to another outlet: pick the outlet, then a PIN of an owner or manager there. */
export function OutletSwitchDialog({ outlets, onClose, onDone }: { outlets: OutletChoice[]; onClose: () => void; onDone: () => void }) {
  const nav = useNavigate();
  const titleId = useId();
  const others = outlets.filter((o) => !o.current);
  const [target, setTarget] = useState(others[0]?.id ?? '');
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const several = new Set(outlets.map((o) => o.restaurantName)).size > 1;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setFields({});
    if (!/^\d{4}$/.test(pin)) {
      setFields({ pin: 'PIN must be 4 digits.' });
      return;
    }
    setBusy(true);
    try {
      await post('/api/pos/switch-outlet', { outletId: target, pin });
      onDone();
      nav('/tables');
    } catch (err) {
      if (err instanceof ApiError && err.fields.pin) setFields({ pin: err.fields.pin });
      else setError(errorText(err, 'Could not switch outlet. Try again.'));
      setPin('');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop">
      <form className="modal stack" role="dialog" aria-modal="true" aria-labelledby={titleId} onSubmit={submit}>
        <h2 id={titleId} className="section-title">
          Switch outlet
        </h2>
        <fieldset className="prices">
          <legend>Move this till to</legend>
          <ul className="outlet-choice">
            {others.map((o) => (
              <li key={o.id}>
                <label className="radio">
                  <input type="radio" name="outlet" checked={target === o.id} onChange={() => setTarget(o.id)} />
                  <Icon name="storefront" /> {o.name} · {o.code}
                  {several ? <span className="muted"> · {o.restaurantName}</span> : null}
                </label>
              </li>
            ))}
          </ul>
        </fieldset>
        <Field
          label="PIN at that outlet"
          type="password"
          inputMode="numeric"
          maxLength={4}
          className="pin-input"
          autoComplete="off"
          value={pin}
          error={fields.pin}
          hint="An owner or manager PIN for the outlet you are moving to."
          onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
          autoFocus
        />
        {error ? <Banner kind="error">{error}</Banner> : null}
        <div className="actions">
          <button className="btn primary" type="submit" disabled={busy || !target}>
            Switch outlet
          </button>
          <button className="btn" type="button" onClick={onClose}>
            Close
          </button>
        </div>
      </form>
    </div>
  );
}
