import { useEffect, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router';
import { ApiError, get, post } from '../api.ts';
import { AuthCard, Banner, Field } from '../components/ui.tsx';

/** Owner accepts the invitation: password and their 4-digit PIN. */
export function Invite() {
  const { token = '' } = useParams();
  const [info, setInfo] = useState<{ email: string; restaurant: string } | null>(null);
  const [linkError, setLinkError] = useState('');
  const [form, setForm] = useState({ password: '', confirmPassword: '', pin: '' });
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  useEffect(() => {
    get(`/api/invites/${encodeURIComponent(token)}`)
      .then(setInfo)
      .catch((e) => setLinkError(e instanceof ApiError ? e.message : 'This invite link is not valid.'));
  }, [token]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    const f: Record<string, string> = {};
    if (form.password.length < 10) f.password = 'Use at least 10 characters.';
    if (form.confirmPassword !== form.password) f.confirmPassword = 'The passwords do not match.';
    if (!/^\d{4}$/.test(form.pin)) f.pin = 'PIN must be 4 digits.';
    setFields(f);
    if (Object.keys(f).length) return;
    try {
      const r = await post(`/api/invites/${encodeURIComponent(token)}/accept`, form);
      setDone(r.message);
    } catch (err) {
      if (err instanceof ApiError && Object.keys(err.fields).length) setFields(err.fields);
      else setError(err instanceof ApiError ? err.message : 'That did not work. Try again.');
    }
  }

  if (done) {
    return (
      <AuthCard title="Set your password">
        <Banner kind="ok">{done}</Banner>
        <Link className="btn primary" to="/login">
          Go to sign in
        </Link>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="Set your password">
      {linkError ? (
        <>
          <Banner kind="error">{linkError}</Banner>
          <Link className="btn" to="/login">
            Owner sign in
          </Link>
        </>
      ) : (
        <form className="stack" onSubmit={submit} noValidate>
          {info ? (
            <p style={{ margin: 0 }}>
              Owner account for <b>{info.restaurant}</b> ({info.email})
            </p>
          ) : null}
          <Field label="Password" type="password" autoComplete="new-password" value={form.password} error={fields.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
          <Field label="Confirm password" type="password" autoComplete="new-password" value={form.confirmPassword} error={fields.confirmPassword} onChange={(e) => setForm({ ...form, confirmPassword: e.target.value })} />
          <Field
            label="PIN (4 digits)"
            type="password"
            inputMode="numeric"
            maxLength={4}
            className="pin-input"
            value={form.pin}
            error={fields.pin}
            hint="You use this PIN to switch to yourself on the till."
            onChange={(e) => setForm({ ...form, pin: e.target.value.replace(/\D/g, '') })}
          />
          <button className="btn primary">Create account</button>
          {error ? <Banner kind="error">{error}</Banner> : null}
        </form>
      )}
    </AuthCard>
  );
}
