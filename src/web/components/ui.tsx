import { useId, type InputHTMLAttributes, type ReactNode } from 'react';

export function Icon({ name }: { name: string }) {
  return (
    <span className="ms" aria-hidden="true">
      {name}
    </span>
  );
}

/** Labelled input with its error message below (design: error = danger border + message + icon). */
export function Field({ label, error, hint, ...input }: { label: string; error?: string; hint?: ReactNode } & InputHTMLAttributes<HTMLInputElement>) {
  const id = useId();
  return (
    <div className={`field${error ? ' has-error' : ''}`}>
      <label htmlFor={id}>{label}</label>
      <input id={id} aria-invalid={error ? true : undefined} aria-describedby={error ? `${id}-err` : undefined} {...input} />
      {hint && !error ? <span className="muted hint">{hint}</span> : null}
      {error ? (
        <span id={`${id}-err`} className="field-error">
          <Icon name="error" /> {error}
        </span>
      ) : null}
    </div>
  );
}

export function Banner({ kind, children }: { kind: 'ok' | 'error' | 'warn'; children: ReactNode }) {
  const icon = kind === 'ok' ? 'check_circle' : kind === 'warn' ? 'warning' : 'error';
  return (
    <div className={`ban ${kind === 'ok' ? 'ok' : kind === 'warn' ? 'wn' : 'er'}`} role={kind === 'ok' ? 'status' : 'alert'}>
      <Icon name={icon} /> {children}
    </div>
  );
}

export function AuthCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="auth-card stack">
      <h1 className="page-title">{title}</h1>
      {children}
    </section>
  );
}

/** Loading state from the design: a spinner with its label kept, announced politely to screen readers. */
export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <p className="loading muted" aria-live="polite" aria-busy="true">
      <span className="spinner" aria-hidden="true" /> {label}
    </p>
  );
}

/** Empty state from the design: what is missing and what to do about it. */
export function EmptyState({ icon, children }: { icon: string; children: ReactNode }) {
  return (
    <section className="card empty">
      <Icon name={icon} />
      <p>{children}</p>
    </section>
  );
}
