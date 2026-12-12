import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { ApiError, post } from '../api.ts';
import { AuthCard, Banner, Field } from '../components/ui.tsx';

/** Owner sign-in. Signing in also sets this browser up as a till; the owner becomes the current user. */
export function OwnerLogin() {
  const nav = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const r = await post<{ twoFactorRedirect?: boolean }>('/api/auth/sign-in/email', { email, password });
      if (r?.twoFactorRedirect) {
        setError('This is a TableOS admin account. Sign in to the control center at /admin/login.');
        return;
      }
      await post('/api/pos/terminals', { name: navigator.userAgent.includes('Mobile') ? 'Phone' : 'Browser' });
      nav('/tables');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Sign-in did not work. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthCard title="Owner sign in">
      <form className="stack" onSubmit={submit} noValidate>
        <Field label="Email" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
        <Field label="Password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        <button className="btn primary" disabled={busy}>
          Sign in <span className="kbd">Enter</span>
        </button>
        {error ? <Banner kind="error">{error}</Banner> : null}
      </form>
    </AuthCard>
  );
}
