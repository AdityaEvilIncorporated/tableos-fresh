import { createHmac } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { hashPassword, symmetricEncrypt, verifyPassword } from 'better-auth/crypto';
import { AppError, invalid } from '../../core/errors.ts';
import { PIN_PATTERN, hashPin, pinLookup } from '../../core/pin.ts';
import { base32Encode, verifyTotp } from '../../core/totp.ts';
import { sha256 } from '../../db/seed-data.ts';
import { asAdmin } from '../../db/tenant.ts';
import { authSecret } from '../../server/auth.ts';
import { setStage } from '../../services/onboarding.ts';
import type { AppEnv } from '../app.ts';

export const INVITE_USED = 'This invite link has already been used. Sign in instead.';
export const INVITE_EXPIRED = 'This invite link has expired. Ask TableOS support for a new one.';
export const INVITE_UNKNOWN = 'This invite link is not valid. Check the link in your email, or ask TableOS support.';
export const SETUP_INVALID = 'This setup link is no longer valid. Ask for a new one.';

function passwordFields(b: { password?: unknown; confirmPassword?: unknown }) {
  const f: Record<string, string> = {};
  if (typeof b.password !== 'string' || b.password.length < 10) f.password = 'Use at least 10 characters.';
  else if (b.password.length > 128) f.password = 'Use at most 128 characters.';
  if (b.confirmPassword !== b.password) f.confirmPassword = 'The passwords do not match.';
  return f;
}

const fail = (f: Record<string, string>) => {
  if (Object.keys(f).length) throw invalid(f, Object.values(f).join(' '));
};

const nameFromEmail = (email: string) => {
  const n = email.split('@')[0].replace(/[._-]+/g, ' ').trim();
  return n ? n[0].toUpperCase() + n.slice(1) : 'Owner';
};

/** TOTP key for an admin setup link: derived from the token, so the QR stays the same on reload. */
const setupTotpRaw = (token: string) => createHmac('sha256', authSecret()).update(`admin-setup:${token}`).digest('hex').slice(0, 32);

export function onboardingRoutes() {
  const r = new Hono<AppEnv>();

  // ---------- owner invitations ----------
  async function loadInvite(token: string, now: Date, lock = false, db?: { query: Function }) {
    const q = `SELECT i.id, i.email, i.expires_at, i.accepted_at, i.restaurant_id, r.name AS restaurant, r.owner_name, o.id AS outlet_id, o.code
                 FROM invitations i JOIN restaurants r ON r.id = i.restaurant_id
                 JOIN outlets o ON o.id = (SELECT o2.id FROM outlets o2 WHERE o2.restaurant_id = r.id ORDER BY o2.created_at, o2.code LIMIT 1)
                WHERE i.token_hash = $1 ${lock ? 'FOR UPDATE OF i' : ''}`;
    const res = db ? await db.query(q, [sha256(token)]) : await asAdmin((d) => d.query(q, [sha256(token)]));
    const inv = res.rows[0];
    if (!inv) throw new AppError(404, 'invite_not_found', INVITE_UNKNOWN);
    if (inv.accepted_at) throw new AppError(409, 'invite_used', INVITE_USED);
    if (new Date(inv.expires_at) <= now) throw new AppError(409, 'invite_expired', INVITE_EXPIRED);
    return inv;
  }


  /** An owner who already runs another restaurant: check their password, then add this restaurant and its outlets. */
  async function acceptAsExistingOwner(
    c: Context<AppEnv>,
    token: string,
    now: Date,
    owner: { id: string; name: string; password: string | null },
    body: { password?: unknown; pin?: unknown },
  ) {
    const f: Record<string, string> = {};
    const ok = typeof body.password === 'string' && owner.password ? await verifyPassword({ hash: owner.password, password: body.password }) : false;
    if (!ok) f.password = 'That is not the password of your TableOS account. Enter the password you sign in with.';
    if (typeof body.pin !== 'string' || !PIN_PATTERN.test(body.pin)) f.pin = 'PIN must be 4 digits.';
    fail(f);
    const pinHash = await hashPin(body.pin as string);
    await asAdmin(async (db) => {
      const inv = await loadInvite(token, now, true, db);
      await db.query(`INSERT INTO restaurant_members(user_id, restaurant_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [owner.id, inv.restaurant_id]);
      const outlets = (await db.query(`SELECT id, pin_key FROM outlets WHERE restaurant_id = $1 ORDER BY created_at`, [inv.restaurant_id])).rows;
      for (const o of outlets) {
        try {
          await db.query(
            `INSERT INTO staff(restaurant_id, outlet_id, name, role, pin_hash, pin_lookup, user_id) VALUES ($1, $2, $3, 'owner', $4, $5, $6)`,
            [inv.restaurant_id, o.id, owner.name, pinHash, pinLookup(body.pin as string, o.pin_key), owner.id],
          );
        } catch (e) {
          if ((e as { code?: string }).code === '23505') throw invalid({ pin: 'This PIN is already used by another staff member. Choose a different PIN.' }, 'This PIN is already used by another staff member. Choose a different PIN.');
          throw e;
        }
      }
      await db.query('UPDATE invitations SET accepted_at = $2 WHERE id = $1', [inv.id, now]);
    });
    return c.json({ message: `The restaurant is added to your account. Sign in to continue.` }, 201);
  }

  r.get('/invites/:token', async (c) => {
    const inv = await loadInvite(c.req.param('token'), c.get('clock').now());
    const existing = inv.email ? await asAdmin((d) => d.query(`SELECT 1 FROM "user" WHERE lower(email) = lower($1) AND role = 'owner'`, [inv.email])) : { rowCount: 0 };
    // needsEmail: invited by WhatsApp only, the owner types their email. existingAccount: they already run another restaurant.
    return c.json({ email: inv.email || null, needsEmail: !inv.email, restaurant: inv.restaurant, outletCode: inv.code, existingAccount: Boolean(existing.rowCount) });
  });

  r.post('/invites/:token/accept', async (c) => {
    const body = (await c.req.json()) as { password?: unknown; confirmPassword?: unknown; pin?: unknown; email?: unknown };
    const now = c.get('clock').now();
    const token = c.req.param('token');
    const first = await loadInvite(token, now); // clear 404/409 before validating fields
    const owner = (
      await asAdmin((d) =>
        d.query(
          `SELECT u.id, u.name, a.password FROM "user" u LEFT JOIN account a ON a."userId" = u.id AND a."providerId" = 'credential'
            WHERE lower(u.email) = lower($1) AND u.role = 'owner'`,
          [first.email || ''],
        ),
      )
    ).rows[0] as { id: string; name: string; password: string | null } | undefined;
    if (owner && first.email) return acceptAsExistingOwner(c, token, now, owner, body);
    const f = passwordFields(body);
    if (typeof body.pin !== 'string' || !PIN_PATTERN.test(body.pin)) f.pin = 'PIN must be 4 digits.';
    const typedEmail = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!first.email && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(typedEmail) || typedEmail.length > 200)) f.email = 'Enter a valid email address. You will sign in with it.';
    fail(f);
    const passwordHash = await hashPassword(body.password as string);
    const pinHash = await hashPin(body.pin as string);
    await asAdmin(async (db) => {
      const inv = await loadInvite(token, now, true, db);
      if (!inv.email) inv.email = typedEmail;
      const exists = await db.query('SELECT 1 FROM "user" WHERE lower(email) = lower($1)', [inv.email]);
      if (exists.rowCount) throw new AppError(409, 'email_taken', 'An account with this email already exists. Sign in instead.');
      const userId = sha256(`${inv.id}:${now.toISOString()}`).slice(0, 32);
      const name = (inv.owner_name as string | null)?.slice(0, 40) || nameFromEmail(inv.email);
      await db.query(`INSERT INTO "user"(id, name, email, "emailVerified", "twoFactorEnabled", role) VALUES ($1, $2, $3, true, false, 'owner')`, [userId, name, inv.email]);
      await db.query(`INSERT INTO account(id, "accountId", "providerId", "userId", password, "updatedAt") VALUES ($1, $2, 'credential', $2, $3, $4)`, [
        sha256(`${userId}:account`).slice(0, 32), userId, passwordHash, now,
      ]);
      await db.query(`INSERT INTO restaurant_members(user_id, restaurant_id) VALUES ($1, $2)`, [userId, inv.restaurant_id]);
      const key = (await db.query('SELECT pin_key FROM outlets WHERE id = $1', [inv.outlet_id])).rows[0].pin_key;
      try {
        await db.query(
          `INSERT INTO staff(restaurant_id, outlet_id, name, role, pin_hash, pin_lookup, user_id) VALUES ($1, $2, $3, 'owner', $4, $5, $6)`,
          [inv.restaurant_id, inv.outlet_id, name, pinHash, pinLookup(body.pin as string, key), userId],
        );
      } catch (e) {
        if ((e as { code?: string }).code === '23505') throw invalid({ pin: 'This PIN is already used by another staff member. Choose a different PIN.' }, 'This PIN is already used by another staff member. Choose a different PIN.');
        throw e;
      }
      await db.query('UPDATE invitations SET accepted_at = $2, email = $3 WHERE id = $1', [inv.id, now, inv.email]);
      await db.query(`UPDATE restaurants SET owner_email = coalesce(owner_email, $2) WHERE id = $1`, [inv.restaurant_id, inv.email]);
      await setStage(db, inv.restaurant_id, 'owner_joined', now);
    });
    return c.json({ message: 'Account created. Sign in to continue.' }, 201);
  });

  // ---------- first admin setup ----------
  async function loadSetup(token: string, now: Date, db?: { query: Function }) {
    const q = `SELECT t.id, t.user_id, u.email FROM admin_setup_tokens t JOIN "user" u ON u.id = t.user_id
                WHERE t.token_hash = $1 AND t.used_at IS NULL AND t.expires_at > $2 AND u.role = 'admin'`;
    const res = db ? await db.query(q, [sha256(token), now]) : await asAdmin((d) => d.query(q, [sha256(token), now]));
    if (!res.rows[0]) throw new AppError(404, 'setup_link_invalid', SETUP_INVALID);
    return res.rows[0] as { id: string; user_id: string; email: string };
  }

  r.get('/admin-setup/:token', async (c) => {
    const token = c.req.param('token');
    const s = await loadSetup(token, c.get('clock').now());
    const secret = base32Encode(Buffer.from(setupTotpRaw(token)));
    const uri = `otpauth://totp/TableOS:${encodeURIComponent(s.email)}?secret=${secret}&issuer=TableOS&algorithm=SHA1&digits=6&period=30`;
    return c.json({ email: s.email, totpSecret: secret, otpauthUri: uri });
  });

  r.post('/admin-setup/:token/complete', async (c) => {
    const token = c.req.param('token');
    const now = c.get('clock').now();
    await loadSetup(token, now);
    const body = (await c.req.json()) as { password?: unknown; confirmPassword?: unknown; code?: unknown };
    const f = passwordFields(body);
    const raw = setupTotpRaw(token);
    if (typeof body.code !== 'string' || !verifyTotp(Buffer.from(raw), body.code.trim(), now.getTime())) {
      f.code = 'That code is not correct. Enter the current 6-digit code from your authenticator app.';
    }
    fail(f);
    const passwordHash = await hashPassword(body.password as string);
    const key = authSecret();
    const secret = await symmetricEncrypt({ key, data: raw });
    const backup = await symmetricEncrypt({ key, data: '[]' });
    await asAdmin(async (db) => {
      const s = await loadSetup(token, now, db);
      await db.query('UPDATE admin_setup_tokens SET used_at = $2 WHERE id = $1', [s.id, now]);
      await db.query(`DELETE FROM account WHERE "userId" = $1 AND "providerId" = 'credential'`, [s.user_id]);
      await db.query(`INSERT INTO account(id, "accountId", "providerId", "userId", password, "updatedAt") VALUES ($1, $2, 'credential', $2, $3, $4)`, [
        sha256(`${s.user_id}:account:${now.toISOString()}`).slice(0, 32), s.user_id, passwordHash, now,
      ]);
      await db.query(`DELETE FROM "twoFactor" WHERE "userId" = $1`, [s.user_id]);
      await db.query(`INSERT INTO "twoFactor"(id, secret, "backupCodes", "userId", verified, "failedVerificationCount") VALUES ($1, $2, $3, $4, true, 0)`, [
        sha256(`${s.user_id}:totp:${now.toISOString()}`).slice(0, 32), secret, backup, s.user_id,
      ]);
      await db.query(`UPDATE "user" SET "twoFactorEnabled" = true, "updatedAt" = $2 WHERE id = $1`, [s.user_id, now]);
      await db.query(`DELETE FROM session WHERE "userId" = $1`, [s.user_id]);
    });
    return c.json({ message: 'Admin account ready. Sign in to continue.' });
  });

  return r;
}
