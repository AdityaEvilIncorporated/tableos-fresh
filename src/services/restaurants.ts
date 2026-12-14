import { randomBytes, randomUUID } from 'node:crypto';
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto';
import type pg from 'pg';
import QRCode from 'qrcode';
import { conflict, invalid, notFound } from '../core/errors.ts';
import { normalisePhone } from '../core/ranges.ts';
import { sha256 } from '../db/seed-data.ts';
import { authSecret } from '../server/auth.ts';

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
  gstin: string | null;
  fssai: string | null;
  /** Null when the owner has only a phone; they type their email on the invite page. */
  ownerEmail: string | null;
  outletCode: string;
  ownerName: string | null;
  ownerPhone: string | null;
  city: string | null;
  outletName: string;
  planId: string;
  templateKey: string | null;
  /** Save without inviting the owner (prepared before the visit). */
  draft: boolean;
  /** The owner already runs another restaurant on TableOS: they accept the invite with their current password. */
  existingOwner?: boolean;
}

/** Outlet code suggestion: first letters of the name's words, else its first letters. */
export function suggestCode(name: string): string {
  const words = name.toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  const initials = words.map((w) => w[0]).join('');
  return (initials.length >= 2 ? initials : words.join('')).slice(0, 4);
}

/**
 * Check the create form. v1 fields keep their v1 messages; GSTIN and FSSAI are optional here and
 * required at the go-live gate instead (docs/onboarding-plan.md 7.1). The owner needs an email or a mobile number.
 */
export function checkRestaurant(body: Record<string, unknown>): NewRestaurant {
  const s = (k: string) => (typeof body[k] === 'string' ? (body[k] as string).trim() : '');
  const phoneRaw = s('ownerPhone');
  const out: NewRestaurant = {
    name: s('name'),
    address: s('address'),
    gstin: s('gstin').toUpperCase() || null,
    fssai: s('fssai') || null,
    ownerEmail: s('ownerEmail').toLowerCase() || null,
    outletCode: s('outletCode').toUpperCase(),
    ownerName: s('ownerName') || null,
    ownerPhone: phoneRaw ? normalisePhone(phoneRaw) : null,
    city: s('city') || null,
    outletName: s('outletName'),
    planId: s('planId') || 'growth',
    templateKey: s('templateKey') || null,
    draft: body.draft === true,
    existingOwner: body.existingOwner === true,
  };
  const fields: Record<string, string> = {};
  if (!out.name || out.name.length > 80) fields.name = 'Enter the restaurant name (up to 80 characters).';
  if (out.address.length > 200) fields.address = 'Enter the address (up to 200 characters).';
  if (!out.address && !out.city) fields.address = 'Enter the address or at least the city.';
  if (out.city && out.city.length > 60) fields.city = 'Enter the city (up to 60 characters).';
  if (out.gstin && !GSTIN.test(out.gstin)) fields.gstin = 'GSTIN must be 15 characters, like 29ABCDE1234F1Z5.';
  if (out.fssai && !FSSAI.test(out.fssai)) fields.fssai = 'FSSAI number must be 14 digits.';
  if (out.ownerEmail && (!EMAIL.test(out.ownerEmail) || out.ownerEmail.length > 200)) fields.ownerEmail = 'Enter a valid email address.';
  if (phoneRaw && !out.ownerPhone) fields.ownerPhone = 'Enter a 10-digit Indian mobile number, like 98765 43210.';
  if (!out.ownerEmail && !phoneRaw) fields.ownerEmail = 'Enter a valid email address.';
  if (out.ownerName && out.ownerName.length > 60) fields.ownerName = 'Enter the owner name (up to 60 characters).';
  if (out.outletCode && !CODE.test(out.outletCode)) fields.outletCode = 'Outlet code must be 1 to 4 capital letters or digits.';
  if (!out.outletCode && !body.autoCode) fields.outletCode = 'Outlet code must be 1 to 4 capital letters or digits.';
  if (out.outletName.length > 60) fields.outletName = 'Enter the outlet name (up to 60 characters).';
  if (!/^[a-z0-9_]{2,30}$/.test(out.planId)) fields.planId = 'Choose a plan.';
  if (out.templateKey && !/^[a-z0-9_]{2,30}$/.test(out.templateKey)) fields.templateKey = 'Choose a template, or none.';
  if (Object.keys(fields).length) throw invalid(fields);
  if (!out.outletName) out.outletName = out.name;
  if (!out.address) out.address = out.city!;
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
  ['tables', 'Tables', `EXISTS (SELECT 1 FROM tables WHERE restaurant_id = r.id AND deleted_at IS NULL AND kind = 'table')`],
  ['staff', 'Staff', `EXISTS (SELECT 1 FROM staff WHERE restaurant_id = r.id AND role <> 'owner' AND active AND deleted_at IS NULL)`],
  ['printer', 'Printer', `EXISTS (SELECT 1 FROM outlets WHERE restaurant_id = r.id AND printer_tested_at IS NOT NULL)`],
  ['first_bill', 'First bill', `EXISTS (SELECT 1 FROM bills WHERE restaurant_id = r.id AND NOT is_test)`],
];

const SELECT = `
  SELECT r.id, r.name, r.address, r.gstin, r.fssai, r.status, r.created_at, o.code AS outlet_code, o.id AS outlet_id,
         r.city, r.owner_name, r.owner_phone, r.owner_email AS contact_email, r.gst_registered,
         ${CHECKS.map(([k, , sql]) => `${sql} AS ${k}`).join(',\n         ')},
         (SELECT u.email FROM restaurant_members m JOIN "user" u ON u.id = m."user_id" WHERE m.restaurant_id = r.id ORDER BY m.created_at LIMIT 1) AS owner_email,
         (SELECT nullif(i.email, '') FROM invitations i WHERE i.restaurant_id = r.id ORDER BY i.created_at DESC LIMIT 1) AS invited_email
    FROM restaurants r JOIN outlets o ON o.id = (SELECT o2.id FROM outlets o2 WHERE o2.restaurant_id = r.id ORDER BY o2.created_at, o2.code LIMIT 1)`;

function view(row: Record<string, unknown>) {
  const checklist: ChecklistRow[] = CHECKS.map(([key, label]) => ({ key, label, done: Boolean(row[key]), status: row[key] ? 'Done' : 'Pending' }));
  const done = checklist.filter((c) => c.done).length;
  return {
    id: row.id as string,
    name: row.name as string,
    address: row.address as string,
    gstin: (row.gstin ?? null) as string | null,
    fssai: (row.fssai ?? null) as string | null,
    outletCode: row.outlet_code as string,
    outletId: row.outlet_id as string,
    status: row.status as 'active' | 'suspended' | 'draft' | 'archived' | 'deleted',
    city: (row.city ?? null) as string | null,
    ownerName: (row.owner_name ?? null) as string | null,
    ownerPhone: (row.owner_phone ?? null) as string | null,
    gstRegistered: row.gst_registered !== false,
    ownerEmail: (row.owner_email ?? row.invited_email ?? row.contact_email ?? null) as string | null,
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

/** WhatsApp share link with the invite message (no email needed). */
export function whatsappLink(phone: string | null, restaurantName: string, link: string) {
  const text = `Hello! Your restaurant ${restaurantName} is ready on TableOS. Open this link to set your password and PIN (valid ${INVITE_DAYS} days): ${link}`;
  const to = phone ? phone.replace(/^\+/, '') : '';
  return `https://wa.me/${to}?text=${encodeURIComponent(text)}`;
}

export const inviteQrSvg = (link: string) => QRCode.toString(link, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });

function inviteEmail(restaurantName: string, link: string) {
  return {
    subject: `Set up ${restaurantName} on TableOS`,
    body: `You have been invited to run ${restaurantName} on TableOS.\n\nSet your password and PIN here (valid ${INVITE_DAYS} days):\n${link}\n`,
  };
}

/**
 * A fresh owner invite link (7 days); older unused links stop working. Queues the email when outgoing email is set up
 * and there is an email. Comes with a QR code of the link and a WhatsApp share link.
 */
export async function issueInvite(
  db: Db, restaurant: { id: string; name: string; ownerPhone?: string | null }, email: string | null, baseUrl: string, now: Date,
) {
  const token = randomBytes(24).toString('base64url');
  const expires = new Date(now.getTime() + INVITE_DAYS * 86400_000);
  await db.query(`UPDATE invitations SET expires_at = least(expires_at, $2) WHERE restaurant_id = $1 AND accepted_at IS NULL`, [restaurant.id, now]);
  await db.query(`INSERT INTO invitations(restaurant_id, email, token_hash, expires_at, token_enc) VALUES ($1, $2, $3, $4, $5)`, [
    restaurant.id, email ?? '', sha256(token), expires, await symmetricEncrypt({ key: authSecret(), data: token }),
  ]);
  const link = `${baseUrl.replace(/\/+$/, '')}/invite/${token}`;
  return inviteResult(db, restaurant, email, link, expires);
}

async function inviteResult(db: Db, restaurant: { name: string; ownerPhone?: string | null }, email: string | null, link: string, expires: Date) {
  const emailed = emailConfigured() && Boolean(email);
  if (emailed) {
    const m = inviteEmail(restaurant.name, link);
    await db.query(`INSERT INTO email_outbox(to_email, subject, body) VALUES ($1, $2, $3)`, [email, m.subject, m.body]);
  }
  return {
    link,
    expiresAt: expires.toISOString(),
    emailed,
    note: emailed ? `Invite emailed to ${email}.` : EMAIL_NOT_SET_UP,
    qrSvg: await inviteQrSvg(link),
    whatsappLink: whatsappLink(restaurant.ownerPhone ?? null, restaurant.name, link),
  };
}

/** Send the current invite link again, unchanged: a new email (when set up) and the same link, QR and WhatsApp link. */
export async function resendInvite(db: Db, restaurant: { id: string; name: string; ownerPhone?: string | null }, baseUrl: string, now: Date) {
  const r = await db.query(
    `SELECT email, token_enc, expires_at FROM invitations
      WHERE restaurant_id = $1 AND accepted_at IS NULL AND token_enc IS NOT NULL AND expires_at > $2
      ORDER BY created_at DESC LIMIT 1`,
    [restaurant.id, now],
  );
  const inv = r.rows[0];
  if (!inv) throw conflict('There is no open invite link to send again. Create a new invite link instead.', 'no_open_invite');
  const token = await symmetricDecrypt({ key: authSecret(), data: inv.token_enc });
  const link = `${baseUrl.replace(/\/+$/, '')}/invite/${token}`;
  return inviteResult(db, restaurant, (inv.email as string) || null, link, new Date(inv.expires_at));
}

/** A free outlet code: the one asked for, or the suggestion from the name with a digit added when taken. */
export async function freeOutletCode(db: Db, name: string): Promise<string> {
  const base = suggestCode(name) || 'R';
  for (let i = 0; i < 100; i++) {
    const code = i === 0 ? base : `${base.slice(0, i < 10 ? 3 : 2)}${i}`;
    if (!(await db.query(`SELECT 1 FROM outlets WHERE code = $1`, [code])).rowCount) return code;
  }
  throw conflict('Could not find a free outlet code. Type one.', 'outlet_code_taken');
}

/** Thrown by provision_restaurant(): SQLSTATE 23505 with the clash in the hint. */
function provisionConflict(e: unknown): never {
  const err = e as { code?: string; hint?: string; message?: string };
  if (err.code === '23505' && err.hint && /^[a-z_]+$/.test(err.hint)) throw conflict(err.message ?? 'Already exists.', err.hint);
  throw e;
}

/**
 * Insert the restaurant and its first outlet through provision_restaurant(), which is idempotent on requestId:
 * a retried create returns the first restaurant (repeated: true). The caller adds the plan, onboarding row and invite.
 */
export async function insertRestaurant(db: Db, input: NewRestaurant, requestId: string = randomUUID()) {
  const before = await db.query(`SELECT restaurant_id FROM provisioning_requests WHERE request_id = $1`, [requestId]);
  if (before.rowCount) {
    const id = before.rows[0].restaurant_id as string;
    const o = await db.query(`SELECT id, code FROM outlets WHERE restaurant_id = $1 ORDER BY created_at, code LIMIT 1`, [id]);
    return { id, outletId: o.rows[0].id as string, outletCode: o.rows[0].code as string, repeated: true };
  }
  if (!input.outletCode) input.outletCode = await freeOutletCode(db, input.name);
  // An owner may run several restaurants, but only when the admin says so: they accept the invite
  // with their current password. Any other existing account (an admin) is refused.
  const existing = await db.query(`SELECT role FROM "user" WHERE lower(email) = lower($1)`, [input.ownerEmail ?? '']);
  const existingOwner = Boolean(existing.rowCount && input.existingOwner && existing.rows[0].role === 'owner');
  if (input.ownerEmail && existing.rowCount && !existingOwner) {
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
    outletName: input.outletName || input.name,
    ...(input.ownerEmail ? { ownerEmail: input.ownerEmail, existingOwner } : {}),
  };
  const r = await db.query(`SELECT provision_restaurant($1, $2) AS id`, [requestId, JSON.stringify(payload)]).catch(provisionConflict);
  const id = r.rows[0].id as string;
  await db.query(
    `UPDATE restaurants SET status = $2, city = $3, owner_name = $4, owner_phone = $5, owner_email = $6 WHERE id = $1`,
    [id, input.draft ? 'draft' : 'active', input.city, input.ownerName, input.ownerPhone, input.ownerEmail],
  );
  const o = await db.query(`SELECT id FROM outlets WHERE restaurant_id = $1 AND code = $2`, [id, input.outletCode]);
  return { id, outletId: o.rows[0].id as string, outletCode: input.outletCode, repeated: false };
}

/** Restaurant, outlet and owner invite in one go (no template or plan); a retry with the same requestId issues a new link only. */
export async function createRestaurant(db: Db, input: NewRestaurant, baseUrl: string, now: Date, requestId?: string) {
  const { id, repeated } = await insertRestaurant(db, input, requestId);
  const invite = input.draft ? null : await issueInvite(db, { id, name: input.name, ownerPhone: input.ownerPhone }, input.ownerEmail, baseUrl, now);
  return { restaurant: await getRestaurant(db, id), invite, repeated };
}

export async function setStatus(db: Db, id: string, status: 'active' | 'suspended') {
  const before = await getRestaurant(db, id);
  if (before.status === 'draft') throw conflict('This restaurant is still a draft. Create it from the onboarding board first.', 'draft');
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
