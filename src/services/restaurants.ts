import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { conflict, invalid, notFound } from '../core/errors.ts';
import { sha256 } from '../db/seed-data.ts';

type Db = Pick<pg.PoolClient, 'query'>;

export const INVITE_DAYS = 7;
export const SUSPENDED_SIGN_IN = 'This restaurant is suspended. Contact TableOS support to reactivate it.';
export const EMAIL_NOT_SET_UP = 'Email is not set up. Copy the invite link and send it to the owner.';

const GSTIN = /^[0-9]{2}[A-Z0-9]{13}$/;
const FSSAI = /^[0-9]{14}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CODE = /^[A-Z0-9]{1,4}$/;

export const emailConfigured = () => Boolean(process.env.SMTP_URL);

export interface NewRestaurant {
  name: string;
  address: string;
  gstin: string;
  fssai: string;
  ownerEmail: string;
  outletCode: string;
  /** The owner already runs another restaurant on TableOS: they accept the invite with their current password. */
  existingOwner?: boolean;
}

/** Outlet code suggestion: first letters of the name's words, else its first letters. */
export function suggestCode(name: string): string {
  const words = name.toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  const initials = words.map((w) => w[0]).join('');
  return (initials.length >= 2 ? initials : words.join('')).slice(0, 4);
}

export function checkRestaurant(body: Record<string, unknown>): NewRestaurant {
  const s = (k: string) => (typeof body[k] === 'string' ? (body[k] as string).trim() : '');
  const out = {
    name: s('name'),
    address: s('address'),
    gstin: s('gstin').toUpperCase(),
    fssai: s('fssai'),
    ownerEmail: s('ownerEmail').toLowerCase(),
    outletCode: s('outletCode').toUpperCase(),
    existingOwner: body.existingOwner === true,
  };
  const fields: Record<string, string> = {};
  if (!out.name || out.name.length > 80) fields.name = 'Enter the restaurant name (up to 80 characters).';
  if (!out.address || out.address.length > 200) fields.address = 'Enter the address (up to 200 characters).';
  if (!GSTIN.test(out.gstin)) fields.gstin = 'GSTIN must be 15 characters, like 29ABCDE1234F1Z5.';
  if (!FSSAI.test(out.fssai)) fields.fssai = 'FSSAI number must be 14 digits.';
  if (!EMAIL.test(out.ownerEmail) || out.ownerEmail.length > 200) fields.ownerEmail = 'Enter a valid email address.';
  if (!CODE.test(out.outletCode)) fields.outletCode = 'Outlet code must be 1 to 4 capital letters or digits.';
  if (Object.keys(fields).length) throw invalid(fields);
  return out;
}

export interface ChecklistRow {
  key: 'menu' | 'tables' | 'staff' | 'printer' | 'first_bill';
  label: string;
  done: boolean;
  status: 'Done' | 'Pending';
}

export const CHECKS: [ChecklistRow['key'], string, string][] = [
  ['menu', 'Menu', `EXISTS (SELECT 1 FROM menu_items WHERE restaurant_id = r.id AND deleted_at IS NULL)`],
  ['tables', 'Tables', `EXISTS (SELECT 1 FROM tables WHERE restaurant_id = r.id AND deleted_at IS NULL)`],
  ['staff', 'Staff', `EXISTS (SELECT 1 FROM staff WHERE restaurant_id = r.id AND role <> 'owner' AND active AND deleted_at IS NULL)`],
  ['printer', 'Printer', `EXISTS (SELECT 1 FROM outlets WHERE restaurant_id = r.id AND printer_tested_at IS NOT NULL)`],
  ['first_bill', 'First bill', `EXISTS (SELECT 1 FROM bills WHERE restaurant_id = r.id)`],
];

const SELECT = `
  SELECT r.id, r.name, r.address, r.gstin, r.fssai, r.status, r.created_at, o.code AS outlet_code, o.id AS outlet_id,
         ${CHECKS.map(([k, , sql]) => `${sql} AS ${k}`).join(',\n         ')},
         (SELECT u.email FROM restaurant_members m JOIN "user" u ON u.id = m."user_id" WHERE m.restaurant_id = r.id ORDER BY m.created_at LIMIT 1) AS owner_email,
         (SELECT i.email FROM invitations i WHERE i.restaurant_id = r.id ORDER BY i.created_at DESC LIMIT 1) AS invited_email
    FROM restaurants r JOIN outlets o ON o.restaurant_id = r.id`;

function view(row: Record<string, unknown>) {
  const checklist: ChecklistRow[] = CHECKS.map(([key, label]) => ({ key, label, done: Boolean(row[key]), status: row[key] ? 'Done' : 'Pending' }));
  const done = checklist.filter((c) => c.done).length;
  return {
    id: row.id as string,
    name: row.name as string,
    address: row.address as string,
    gstin: row.gstin as string,
    fssai: row.fssai as string,
    outletCode: row.outlet_code as string,
    outletId: row.outlet_id as string,
    status: row.status as 'active' | 'suspended' | 'draft' | 'archived' | 'deleted',
    ownerEmail: (row.owner_email ?? row.invited_email ?? null) as string | null,
    ownerJoined: Boolean(row.owner_email),
    checklist,
    progress: `${done} of ${checklist.length} done`,
    createdAt: new Date(row.created_at as string).toISOString(),
  };
}
export type RestaurantView = ReturnType<typeof view>;

export async function listRestaurants(db: Db): Promise<RestaurantView[]> {
  return (await db.query(`${SELECT} ORDER BY lower(r.name)`)).rows.map(view);
}

export async function getRestaurant(db: Db, id: string): Promise<RestaurantView> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('This restaurant does not exist. Go back to the restaurant list and open it again.');
  const r = await db.query(`${SELECT} WHERE r.id = $1`, [id]);
  if (!r.rowCount) throw notFound('This restaurant does not exist. Go back to the restaurant list and open it again.');
  return view(r.rows[0]);
}

/** A fresh owner invite link (7 days). Queues the email when outgoing email is set up. */
export async function issueInvite(db: Db, restaurant: { id: string; name: string }, email: string, baseUrl: string, now: Date) {
  const token = randomBytes(24).toString('base64url');
  const expires = new Date(now.getTime() + INVITE_DAYS * 86400_000);
  await db.query(`INSERT INTO invitations(restaurant_id, email, token_hash, expires_at) VALUES ($1, $2, $3, $4)`, [
    restaurant.id, email, sha256(token), expires,
  ]);
  const link = `${baseUrl.replace(/\/+$/, '')}/invite/${token}`;
  const emailed = emailConfigured();
  if (emailed) {
    await db.query(`INSERT INTO email_outbox(to_email, subject, body) VALUES ($1, $2, $3)`, [
      email,
      `Set up ${restaurant.name} on TableOS`,
      `You have been invited to run ${restaurant.name} on TableOS.\n\nSet your password and PIN here (valid ${INVITE_DAYS} days):\n${link}\n`,
    ]);
  }
  return { link, expiresAt: expires.toISOString(), emailed, note: emailed ? `Invite emailed to ${email}.` : EMAIL_NOT_SET_UP };
}

/** Thrown by provision_restaurant(): SQLSTATE 23505 with the clash in the hint. */
function provisionConflict(e: unknown): never {
  const err = e as { code?: string; hint?: string; message?: string };
  if (err.code === '23505' && err.hint && /^[a-z_]+$/.test(err.hint)) throw conflict(err.message ?? 'Already exists.', err.hint);
  throw e;
}

/**
 * Create a restaurant, its outlet and the owner invite through provision_restaurant(), which is
 * idempotent on requestId: a retried create returns the first restaurant and a fresh invite link is not made twice.
 */
export async function createRestaurant(db: Db, input: NewRestaurant, baseUrl: string, now: Date, requestId: string = randomUUID()) {
  const token = randomBytes(24).toString('base64url');
  const expires = new Date(now.getTime() + INVITE_DAYS * 86400_000);
  const before = await db.query(`SELECT restaurant_id FROM provisioning_requests WHERE request_id = $1`, [requestId]);
  // An owner may run several restaurants, but only when the admin says so: they accept the invite
  // with their current password. Any other existing account (an admin) is refused.
  const existing = await db.query(`SELECT role FROM "user" WHERE lower(email) = lower($1)`, [input.ownerEmail]);
  const existingOwner = Boolean(existing.rowCount && input.existingOwner && existing.rows[0].role === 'owner');
  if (!before.rowCount && existing.rowCount && !existingOwner) {
    throw conflict(
      existing.rows[0].role === 'owner'
        ? 'This owner already has a TableOS account. Tick "Owner already uses TableOS" to add this restaurant to their account.'
        : 'An account with this email already exists. Use another email for the owner.',
      'email_taken',
    );
  }
  const payload = {
    name: input.name,
    address: input.address,
    gstin: input.gstin,
    fssai: input.fssai,
    outletCode: input.outletCode,
    outletName: input.name,
    ownerEmail: input.ownerEmail,
    existingOwner,
    inviteTokenHash: sha256(token),
    inviteExpiresAt: expires.toISOString(),
  };
  const r = await db.query(`SELECT provision_restaurant($1, $2) AS id`, [requestId, JSON.stringify(payload)]).catch(provisionConflict);
  const id = r.rows[0].id as string;
  const link = `${baseUrl.replace(/\/+$/, '')}/invite/${token}`;
  if (before.rowCount) {
    // A retry: the first call's link cannot be shown again (only its hash is kept), so issue a new one.
    const invite = await issueInvite(db, { id, name: input.name }, input.ownerEmail, baseUrl, now);
    return { restaurant: await getRestaurant(db, id), invite, repeated: true };
  }
  const emailed = emailConfigured();
  if (emailed) {
    await db.query(`INSERT INTO email_outbox(to_email, subject, body) VALUES ($1, $2, $3)`, [
      input.ownerEmail,
      `Set up ${input.name} on TableOS`,
      `You have been invited to run ${input.name} on TableOS.\n\nSet your password and PIN here (valid ${INVITE_DAYS} days):\n${link}\n`,
    ]);
  }
  const invite = { link, expiresAt: expires.toISOString(), emailed, note: emailed ? `Invite emailed to ${input.ownerEmail}.` : EMAIL_NOT_SET_UP };
  return { restaurant: await getRestaurant(db, id), invite };
}

export async function setStatus(db: Db, id: string, status: 'active' | 'suspended') {
  const before = await getRestaurant(db, id);
  if (before.status !== status) {
    await db.query(`UPDATE restaurants SET status = $2, status_seq = status_seq + 1, updated_at = now() WHERE id = $1`, [id, status]);
  }
  return getRestaurant(db, id);
}

/** Whether the owner account's restaurant is suspended, archived or deleted (for sign-in and till setup). */
export async function ownerRestaurantSuspended(db: Db, userId: string): Promise<boolean> {
  const r = await db.query(
    // An owner of several restaurants is stopped only when none of them is open (active or draft).
    `SELECT bool_and(r.status NOT IN ('active', 'draft')) AS all_suspended FROM restaurant_members m JOIN restaurants r ON r.id = m.restaurant_id WHERE m.user_id = $1`,
    [userId],
  );
  return r.rows[0]?.all_suspended === true;
}
