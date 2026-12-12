import { hubContext } from '../db/context.ts';
import { asAdmin } from '../db/tenant.ts';
import { kickOutbox } from '../server/mailer.ts';
import { emailConfigured } from './restaurants.ts';
import { daySummary, summaryEmail } from './summary.ts';

/**
 * When a shift closes and outgoing email is set up, the owner gets the day summary by email.
 * Runs in the cloud only (the Windows app's closes arrive by sync). Never fails the close.
 */
export async function queueDaySummary(outletId: string, date: string) {
  if (hubContext() || !emailConfigured()) return false;
  try {
    const queued = await asAdmin(async (db) => {
      const o = (await db.query(
        `SELECT r.name, r.id FROM outlets o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.id = $1`,
        [outletId],
      )).rows[0];
      if (!o) return false;
      const owners = (await db.query(
        `SELECT u.email FROM restaurant_members m JOIN "user" u ON u.id = m.user_id WHERE m.restaurant_id = $1 ORDER BY m.created_at`,
        [o.id],
      )).rows;
      if (!owners.length) return false;
      const mail = summaryEmail(o.name, await daySummary(db, outletId, date));
      for (const w of owners) await db.query(`INSERT INTO email_outbox(to_email, subject, body) VALUES ($1, $2, $3)`, [w.email, mail.subject, mail.body]);
      return true;
    });
    if (queued) kickOutbox();
    return queued;
  } catch (e) {
    console.error('day summary email', e);
    return false;
  }
}
