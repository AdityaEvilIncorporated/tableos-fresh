import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, post, errorText } from '../api.ts';
import { Banner, Icon } from '../components/ui.tsx';

/** Switch user: a 4-digit PIN, typed or tapped. */
export function PinDialog({ onDone, onClose, closable }: { onDone: () => void; onClose: () => void; closable: boolean }) {
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => input.current?.focus(), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && closable && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [closable, onClose]);

  async function submit(e?: FormEvent, value = pin) {
    e?.preventDefault();
    if (value.length !== 4) return;
    setBusy(true);
    setError('');
    try {
      await post('/api/pos/switch-user', { pin: value });
      setPin('');
      onDone();
    } catch (err) {
      setError(errorText(err, 'That did not work. Try again.'));
      setPin('');
      input.current?.focus();
    } finally {
      setBusy(false);
    }
  }

  const tap = (d: string) => {
    const next = (pin + d).slice(0, 4);
    setPin(next);
    if (next.length === 4) void submit(undefined, next);
  };

  return (
    <div className="modal-backdrop">
      <div className="modal stack" role="dialog" aria-modal="true" aria-labelledby="pin-title">
        <div className="row">
          <h2 id="pin-title" style={{ margin: 0, fontSize: 'var(--fs-lg)' }}>
            Switch user
          </h2>
          {closable ? (
            <button className="btn" onClick={onClose}>
              <Icon name="close" /><span className="sr-only">Close</span> <span className="kbd">Esc</span>
            </button>
          ) : null}
        </div>
        <form className="stack" onSubmit={submit}>
          <div className="field">
            <label htmlFor="pin">Enter your 4-digit PIN</label>
            <input
              id="pin"
              ref={input}
              className="pin-input"
              type="password"
              inputMode="numeric"
              autoComplete="off"
              maxLength={4}
              value={pin}
              onChange={(e) => {
                const v = e.target.value.replace(/\D/g, '').slice(0, 4);
                setPin(v);
                if (v.length === 4) void submit(undefined, v);
              }}
            />
          </div>
          <div className="pinpad" aria-hidden="true">
            {['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0'].map((d, i) =>
              d ? (
                <button key={i} type="button" className="btn" tabIndex={-1} onClick={() => tap(d)} disabled={busy}>
                  {d}
                </button>
              ) : (
                <span key={i} />
              ),
            )}
            <button type="button" className="btn" tabIndex={-1} onClick={() => setPin(pin.slice(0, -1))} disabled={busy}>
              <Icon name="backspace" />
            </button>
          </div>
          <button className="btn primary" disabled={busy || pin.length !== 4} style={{ justifyContent: 'center' }}>
            Switch
          </button>
          {error ? <Banner kind="error">{error}</Banner> : null}
        </form>
      </div>
    </div>
  );
}
