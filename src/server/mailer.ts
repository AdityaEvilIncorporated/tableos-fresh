import nodemailer from 'nodemailer';
import { getOwnerPool } from '../db/pg.ts';

export const MAX_ATTEMPTS = 3;
/** Wait before trying a failed message again. */
export const RETRY_MINUTES = 5;
type Send = (m: { to: string; subject: string; text: string }) => Promise<unknown>;

let transport: { url: string; send: Send } | undefined;

/** The SMTP transport from SMTP_URL (for example smtps://user:pass@smtp.example.com:465), or null when email is not set up. */
function defaultSend(): Send | null {
  const url = process.env.SMTP_URL;
  if (!url) return null;
  if (transport?.url !== url) {
    const t = nodemailer.createTransport(url);
    const from = process.env.MAIL_FROM || 'TableOS <no-reply@tableos.invalid>';
    transport = { url, send: (m) => t.sendMail({ from, ...m }) };
  }
  return transport.send;
}

let running: Promise<number> | null = null;

/**
 * Send what is waiting in email_outbox. Each message is tried at most 3 times; failures keep their error.
 * Runs of the real sender never overlap; a sender passed in (tests) runs on its own.
 */
export function flushOutbox(custom?: Send): Promise<number> {
  const send = custom ?? defaultSend();
  if (!send) return Promise.resolve(0);
  if (custom) return drain(send);
  running ??= drain(send).finally(() => {
    running = null;
  });
  return running;
}

/** Claims up to 20 due messages (so two servers never send the same one), then sends them. */
async function drain(send: Send): Promise<number> {
  const db = getOwnerPool();
  let sent = 0;
  const r = await db.query(
    `UPDATE email_outbox SET attempts = attempts + 1, next_try_at = now() + interval '${RETRY_MINUTES} minutes'
      WHERE id IN (SELECT id FROM email_outbox WHERE sent_at IS NULL AND attempts < $1 AND (next_try_at IS NULL OR next_try_at <= now())
                    ORDER BY created_at LIMIT 20 FOR UPDATE SKIP LOCKED)
      RETURNING id, to_email, subject, body`,
    [MAX_ATTEMPTS],
  );
  for (const m of r.rows) {
    try {
      await send({ to: m.to_email, subject: m.subject, text: m.body });
      await db.query(`UPDATE email_outbox SET sent_at = now(), error = NULL WHERE id = $1`, [m.id]);
      sent++;
    } catch (e) {
      await db.query(`UPDATE email_outbox SET error = $2 WHERE id = $1`, [m.id, String((e as Error).message).slice(0, 500)]);
    }
  }
  return sent;
}

/** Try soon after something was queued; never fails the request that queued it. */
export function kickOutbox() {
  if (!process.env.SMTP_URL) return;
  setTimeout(() => void flushOutbox().catch((e) => console.error('email outbox', e)), 0).unref?.();
}

/** Every minute while the server runs (Cloud Run may pause between requests; kickOutbox covers that). */
export function startOutbox(everyMs = 60_000) {
  if (!process.env.SMTP_URL) return () => undefined;
  const t = setInterval(() => void flushOutbox().catch((e) => console.error('email outbox', e)), everyMs);
  t.unref();
  kickOutbox();
  return () => clearInterval(t);
}
