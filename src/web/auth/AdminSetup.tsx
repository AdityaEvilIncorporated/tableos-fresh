import { useEffect, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router';
import QRCode from 'qrcode';
import { ApiError, get, post } from '../api.ts';
import { AuthCard, Banner, Field } from '../components/ui.tsx';

/** First admin setup from the link printed by admin:create / go-live. */
export function AdminSetup() {
  const { token = '' } = useParams();
  const [info, setInfo] = useState<{ email: string; totpSecret: string; otpauthUri: string } | null>(null);
  const [qr, setQr] = useState('');
  const [invalid, setInvalid] = useState('');
  const [form, setForm] = useState({ password: '', confirmPassword: '', code: '' });
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  useEffect(() => {
    get(`/api/admin-setup/${encodeURIComponent(token)}`)
      .then(async (r) => {
        setInfo(r);
        setQr(await QRCode.toString(r.otpauthUri, { type: 'svg', margin: 0 }));
      })
      .catch((e) => setInvalid(e instanceof ApiError ? e.message : 'This setup link is no longer valid. Ask for a new one.'));
  }, [token]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    const f: Record<string, string> = {};
    if (form.password.length < 10) f.password = 'Use at least 10 characters.';
    if (form.confirmPassword !== form.password) f.confirmPassword = 'The passwords do not match.';
    if (!/^\d{6}$/.test(form.code)) f.code = 'Enter the 6-digit code from your authenticator app.';
    setFields(f);
    if (Object.keys(f).length) return;
    try {
      const r = await post(`/api/admin-setup/${encodeURIComponent(token)}/complete`, form);
      setDone(r.message);
    } catch (err) {
      if (err instanceof ApiError && Object.keys(err.fields).length) setFields(err.fields);
      else setError(err instanceof ApiError ? err.message : 'Setup did not work. Try again.');
    }
  }

  if (invalid) {
    return (
      <AuthCard title="Set up admin account">
        <Banner kind="error">{invalid}</Banner>
      </AuthCard>
    );
  }
  if (done) {
    return (
      <AuthCard title="Set up admin account">
        <Banner kind="ok">{done}</Banner>
        <Link className="btn primary" to="/admin/login">
          Go to admin sign in
        </Link>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="Set up admin account">
      {!info ? (
        <p className="muted">Loading…</p>
      ) : (
        <form className="stack" onSubmit={submit} noValidate>
          <p style={{ margin: 0 }}>
            Account: <b>{info.email}</b>
          </p>
          <Field label="New password" type="password" autoComplete="new-password" value={form.password} error={fields.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
          <Field label="Confirm password" type="password" autoComplete="new-password" value={form.confirmPassword} error={fields.confirmPassword} onChange={(e) => setForm({ ...form, confirmPassword: e.target.value })} />
          <div className="stack" style={{ gap: 'var(--s2)' }}>
            <b>Add TableOS to your authenticator app</b>
            <div className="qr" role="img" aria-label="QR code for your authenticator app" dangerouslySetInnerHTML={{ __html: qr }} />
            <span className="muted">Or enter this key:</span>
            <code className="secret">{info.totpSecret}</code>
          </div>
          <Field label="Authentication code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={form.code} error={fields.code} onChange={(e) => setForm({ ...form, code: e.target.value.replace(/\D/g, '') })} />
          <button className="btn primary">Set up account</button>
          {error ? <Banner kind="error">{error}</Banner> : null}
        </form>
      )}
    </AuthCard>
  );
}
