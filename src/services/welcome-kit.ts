import type pg from 'pg';
import { notFound } from '../core/errors.ts';
import { A4, PdfDoc, type PdfPage, textWidth } from '../core/pdf.ts';
import { addQrPages } from './bulk-setup.ts';

type Db = Pick<pg.PoolClient, 'query'>;

/** Split text into lines that fit `max` points at `size`. */
export function wrapText(s: string, size: number, max: number, bold = false): string[] {
  const out: string[] = [];
  let line = '';
  for (const word of s.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (line && textWidth(next, size, bold) > max) {
      out.push(line);
      line = word;
    } else line = next;
  }
  if (line) out.push(line);
  return out;
}

export interface KitInfo {
  restaurant: string;
  outletCode: string;
  ownerEmail: string | null;
  baseUrl: string;
  supportPhone: string | null;
  supportEmail: string | null;
  tables: { label: string; code: string }[];
}

export async function kitInfo(db: Db, restaurantId: string, baseUrl: string): Promise<KitInfo> {
  const r = (
    await db.query(
      `SELECT r.name, o.id AS outlet_id, o.code,
              coalesce((SELECT u.email FROM restaurant_members m JOIN "user" u ON u.id = m.user_id WHERE m.restaurant_id = r.id ORDER BY m.created_at LIMIT 1), r.owner_email) AS email
         FROM restaurants r JOIN outlets o ON o.id = (SELECT o2.id FROM outlets o2 WHERE o2.restaurant_id = r.id ORDER BY o2.created_at, o2.code LIMIT 1)
        WHERE r.id = $1`,
      [restaurantId],
    )
  ).rows[0];
  if (!r) throw notFound('This restaurant does not exist.');
  const tables = (
    await db.query(`SELECT label, code FROM tables WHERE outlet_id = $1 AND deleted_at IS NULL AND kind = 'table' ORDER BY position, label`, [r.outlet_id])
  ).rows as { label: string; code: string }[];
  return {
    restaurant: r.name,
    outletCode: r.code,
    ownerEmail: r.email ?? null,
    baseUrl: baseUrl.replace(/\/+$/, ''),
    supportPhone: process.env.SUPPORT_PHONE?.trim() || null,
    supportEmail: process.env.SUPPORT_EMAIL?.trim() || null,
    tables,
  };
}

/** The sign-in and support text (also the body of the welcome email). Never contains a password. */
export function signInLines(k: KitInfo): string[] {
  return [
    `1. On the billing computer or tablet, open ${k.baseUrl}/login`,
    `2. Email: ${k.ownerEmail ?? 'the email your invite was sent to'}`,
    '3. Password: the one you chose when you opened your invite link. TableOS never sends or asks for your password.',
    '4. This browser becomes a till. Enter your 4-digit PIN.',
    `5. Open Setup and follow the 8 steps. Your outlet code is ${k.outletCode}.`,
  ];
}

export const STAFF_GUIDE: [string, string][] = [
  ['Switch user', 'Tap your name at the top, then enter your own 4-digit PIN. Never use someone else\'s PIN.'],
  ['Take an order', 'Tables, then tap the table, tap items to add them, then Send to kitchen.'],
  ['Change an order', 'Before sending, change the quantity or remove the item. After sending, cancel it with a reason.'],
  ['Bill', 'On the table, press Bill, check the total, then Issue bill. The bill prints.'],
  ['Payment', 'Choose Cash, Card or UPI, enter the amount, then Record payment. The table is free again.'],
  ['End of day', 'Shift, then Close shift with the cash counted. The owner gets the day summary.'],
  ['No internet?', 'With the Windows app on the billing PC, keep billing as usual. It catches up when the internet is back.'],
];

export function supportLine(k: KitInfo) {
  const parts = [k.supportPhone ? `Phone ${k.supportPhone}` : null, k.supportEmail ? `Email ${k.supportEmail}` : null].filter(Boolean);
  return parts.length ? `TableOS support: ${parts.join(' · ')}` : 'TableOS support: ask your onboarding agent for the support number.';
}

function block(page: PdfPage, y: number, text: string, size: number, opts: { bold?: boolean; indent?: number; gap?: number } = {}) {
  const x = 56 + (opts.indent ?? 0);
  for (const l of wrapText(text, size, A4.w - x - 56, opts.bold)) {
    page.text(x, y, l, size, { bold: opts.bold });
    y -= size * 1.4;
  }
  return y - (opts.gap ?? 4);
}

/** Welcome kit PDF: owner sign-in steps, a one-page staff quick guide, then the table QR cards. */
export function welcomeKit(k: KitInfo): Buffer {
  const doc = new PdfDoc(`${k.restaurant} welcome kit`);
  const p1 = doc.page();
  let y = A4.h - 72;
  y = block(p1, y, 'Welcome to TableOS', 24, { bold: true, gap: 6 });
  y = block(p1, y, k.restaurant, 16, { gap: 18 });
  y = block(p1, y, 'Sign in', 14, { bold: true });
  for (const l of signInLines(k)) y = block(p1, y, l, 11, { indent: 8 });
  y -= 14;
  y = block(p1, y, 'Your first day', 14, { bold: true });
  for (const l of [
    'Make one test bill in Setup, then press Go live. The test bill is removed and your first real bill is number 1.',
    'Give each staff member their PIN slip. Each person bills with their own PIN.',
    'Put a QR card on each table (pages 3 onwards). Guests scan it to order.',
  ]) y = block(p1, y, `- ${l}`, 11, { indent: 8 });
  y -= 14;
  block(p1, y, supportLine(k), 11, { bold: true });

  const p2 = doc.page();
  y = A4.h - 72;
  y = block(p2, y, 'Staff quick guide', 20, { bold: true, gap: 4 });
  y = block(p2, y, k.restaurant, 12, { gap: 16 });
  for (const [title, text] of STAFF_GUIDE) {
    y = block(p2, y, title, 13, { bold: true, gap: 0 });
    y = block(p2, y, text, 11, { indent: 8, gap: 10 });
  }
  block(p2, y - 6, supportLine(k), 10);

  if (k.tables.length) addQrPages(doc, k.tables, k.restaurant, k.baseUrl);
  return doc.toBuffer();
}

/** The welcome email: the same text as the kit's first pages (the printable PDF comes from the control center). */
export function welcomeEmail(k: KitInfo) {
  return {
    subject: `Welcome to TableOS, ${k.restaurant}`,
    body: [
      `Welcome to TableOS, ${k.restaurant}.`,
      '',
      'Sign in',
      ...signInLines(k),
      '',
      'Staff quick guide',
      ...STAFF_GUIDE.map(([t, x]) => `- ${t}: ${x}`),
      '',
      supportLine(k),
    ].join('\n'),
  };
}

/** At go-live, when outgoing email is set up: the welcome text to the owner. Never fails go-live. */
export async function queueWelcomeEmail(db: Db, restaurantId: string, baseUrl: string) {
  const k = await kitInfo(db, restaurantId, baseUrl);
  if (!k.ownerEmail) return false;
  const mail = welcomeEmail(k);
  await db.query(`INSERT INTO email_outbox(to_email, subject, body) VALUES ($1, $2, $3)`, [k.ownerEmail, mail.subject, mail.body]);
  return true;
}
