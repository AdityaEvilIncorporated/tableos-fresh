import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { get, post, errorText } from '../api.ts';
import { AuthCard, Banner, Field, Icon } from '../components/ui.tsx';

interface OwnerOutlet {
  id: string;
  code: string;
  name: string;
  restaurantName: string;
}

/**
 * Owner sign-in. Signing in also sets this browser up as a till; the owner becomes the current user.
 * An owner with several outlets picks the outlet this till serves.
 */
export function OwnerLogin() {
  const nav = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [outlets, setOutlets] = useState<OwnerOutlet[] | null>(null);

  const tillName = () => (navigator.userAgent.includes('Mobile') ? 'Phone' : 'Browser');

  async function openTill(outletId?: string) {
    await post('/api/pos/terminals', { name: tillName(), ...(outletId ? { outletId } : {}) });
    nav('/tables');
  }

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
      const mine = await get<{ outlets: OwnerOutlet[] }>('/api/pos/owner-outlets').catch(() => ({ outlets: [] as OwnerOutlet[] }));
      if (mine.outlets.length > 1) {
        setOutlets(mine.outlets);
        return;
      }
      await openTill();
    } catch (err) {
      setError(errorText(err, 'Sign-in did not work. Try again.'));
    } finally {
      setBusy(false);
    }
  }

  async function choose(id: string) {
    setError('');
    setBusy(true);
    try {
      await openTill(id);
    } catch (err) {
      setError(errorText(err, 'Could not open the till. Try again.'));
    } finally {
      setBusy(false);
    }
  }

  if (outlets) {
    const several = new Set(outlets.map((o) => o.restaurantName)).size > 1;
    return (
      <AuthCard title="Choose outlet">
        <p className="muted" style={{ margin: 0 }}>
          Which outlet is this till at? You can move it later with Switch outlet.
        </p>
        <ul className="outlet-choice" aria-label="Your outlets">
          {outlets.map((o) => (
            <li key={o.id}>
              <button type="button" className="btn" disabled={busy} onClick={() => void choose(o.id)}>
                <Icon name="storefront" />
                <span>
                  <b>{o.name}</b> · {o.code}
                  {several ? <span className="muted"> · {o.restaurantName}</span> : null}
                </span>
              </button>
            </li>
          ))}
        </ul>
        {error ? <Banner kind="error">{error}</Banner> : null}
      </AuthCard>
    );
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
