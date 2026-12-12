import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { ApiError, post } from '../api.ts';
import { AuthCard, Banner, Field } from '../components/ui.tsx';

/** A waiter's phone on the outlet Wi-Fi enters the code shown on the billing PC once. */
export function PairPage() {
  const nav = useNavigate();
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    try {
      await post('/api/pair', { code: code.trim() });
      nav('/tables');
    } catch (x) {
      setError(x instanceof ApiError ? x.message : 'Could not reach the billing PC. Check the Wi-Fi and try again.');
    }
  }
  return (
    <AuthCard title="Pair this phone">
      <form className="stack" onSubmit={(e) => void submit(e)} noValidate>
        <p className="muted">Enter the pairing code shown on the billing PC.</p>
        <Field label="Pairing code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} />
        {error ? <Banner kind="error">{error}</Banner> : null}
        <button className="btn primary big" type="submit" disabled={code.length !== 6}>
          Pair
        </button>
      </form>
    </AuthCard>
  );
}
