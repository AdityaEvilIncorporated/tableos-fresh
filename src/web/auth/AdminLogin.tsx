import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { ApiError, post } from '../api.ts';
import { AuthCard, Banner, Field } from '../components/ui.tsx';

/** Control center sign-in: email + password, then the authenticator code. */
export function AdminLogin() {
  const nav = useNavigate();
  const [step, setStep] = useState<'password' | 'code'>('password');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      if (step === 'password') {
        const r = await post<{ twoFactorRedirect?: boolean; user?: { role: string } }>('/api/auth/sign-in/email', { email, password });
        if (r?.twoFactorRedirect) setStep('code');
        else setError('This account is not a TableOS admin account. Restaurant owners sign in at /login.');
      } else {
        await post('/api/auth/two-factor/verify-totp', { code: code.trim() });
        nav('/restaurants');
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Sign-in did not work. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthCard title="Admin sign in">
      <form className="stack" onSubmit={submit} noValidate>
        {step === 'password' ? (
          <>
            <Field label="Email" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
            <Field label="Password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
            <button className="btn primary" disabled={busy}>
              Continue
            </button>
          </>
        ) : (
          <>
            <p className="muted" style={{ margin: 0 }}>
              Open your authenticator app and enter the 6-digit code for TableOS.
            </p>
            <Field
              label="Authentication code"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              required
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
              autoFocus
            />
            <button className="btn primary" disabled={busy || code.length !== 6}>
              Verify
            </button>
          </>
        )}
        {error ? <Banner kind="error">{error}</Banner> : null}
      </form>
    </AuthCard>
  );
}
