import { Hono, type MiddlewareHandler } from 'hono';
import QRCode from 'qrcode';
import { AppError, badRequest } from '../../core/errors.ts';
import { Limiter } from '../../core/limiter.ts';
import { asAdmin, withTenant } from '../../db/tenant.ts';
import { chooseVirtualPrinter, confirmStep, goLive, makeTestBill, saveDetails, wizardOf } from '../../services/setup-wizard.ts';
import { posFeatures } from '../middleware/features.ts';
import { isOn } from '../../shared/features.ts';
import type { AppEnv } from '../app.ts';
import { cloudOnly, posOf, requirePos } from '../middleware/pos.ts';
import { scope } from './orders.ts';
import { publicBaseUrl } from './admin.ts';
import { requireOwner } from './owner.ts';
import { kickOutbox } from '../../server/mailer.ts';
import { emailConfigured } from '../../services/restaurants.ts';
import { queueWelcomeEmail } from '../../services/welcome-kit.ts';

const body = async (c: { req: { json: () => Promise<unknown> } }) => {
  const b = await c.req.json().catch(() => null);
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw badRequest('Send a JSON object.', 'invalid_json');
  return b as Record<string, unknown>;
};

/** Wizard changes per restaurant: 60 a minute is far more than a person clicks. */
const wizardLimit = new Limiter(60, 60_000);
export const resetWizardLimit = () => wizardLimit.clear();

/** The owner's setup wizard (docs/onboarding-plan.md sections 8 and 9). Owner only, browser POS only. */
export function setupRoutes() {
  const r = new Hono<AppEnv>();
  const owner = [requirePos(), requireOwner, cloudOnly] as const;
  const limited: MiddlewareHandler<AppEnv> = async (c, next) => {
    const id = c.get('pos')!.restaurantId;
    if (wizardLimit.blocked(id)) throw new AppError(429, 'rate_limited', 'Too many changes in a minute. Wait a minute, then try again.');
    wizardLimit.hit(id);
    await next();
  };
  const now = (c: { get: (k: 'clock') => { now: () => Date } }) => c.get('clock').now();
  /** Which features are on for this outlet: the wizard leaves out steps for features that are off. */
  const featureCheck = async (c: Parameters<typeof posFeatures>[0]) => {
    const f = await posFeatures(c);
    return (k: string) => !f || isOn(f, k);
  };

  r.get('/setup/wizard', ...owner, async (c) => {
    const p = posOf(c);
    const on = await featureCheck(c);
    return c.json({ wizard: await withTenant(p, (db) => wizardOf(db, p.restaurantId, p.outletId, on)) });
  });

  r.put('/setup/details', ...owner, limited, async (c) => {
    const p = posOf(c);
    const on = await featureCheck(c);
    const b = await body(c);
    await asAdmin((db) => saveDetails(db, p.restaurantId, b, now(c)));
    return c.json({ message: 'Details saved.', wizard: await withTenant(p, (db) => wizardOf(db, p.restaurantId, p.outletId, on)) });
  });

  r.post('/setup/steps/:step/done', ...owner, limited, async (c) => {
    const p = posOf(c);
    const on = await featureCheck(c);
    await withTenant(p, (db) => confirmStep(db, p.restaurantId, c.req.param('step'), now(c)));
    return c.json({ message: 'Step done.', wizard: await withTenant(p, (db) => wizardOf(db, p.restaurantId, p.outletId, on)) });
  });

  r.post('/setup/printer/virtual', ...owner, limited, async (c) => {
    const p = posOf(c);
    const on = await featureCheck(c);
    await withTenant(p, (db) => chooseVirtualPrinter(db, p.restaurantId, now(c)));
    return c.json({ message: 'Bills show on the screen until a printer is connected.', wizard: await withTenant(p, (db) => wizardOf(db, p.restaurantId, p.outletId, on)) });
  });

  r.post('/setup/test-bill', ...owner, limited, async (c) => {
    const p = posOf(c);
    const on = await featureCheck(c);
    const s = scope(c);
    const bill = await withTenant(p, (db) => makeTestBill(db, s));
    return c.json(
      { bill, message: `Test bill ${bill.invoice} made. It is not a tax invoice and is removed when you go live.`, wizard: await withTenant(p, (db) => wizardOf(db, p.restaurantId, p.outletId, on)) },
      201,
    );
  });

  r.post('/setup/go-live', ...owner, limited, async (c) => {
    const p = posOf(c);
    const on = await featureCheck(c);
    const out = await asAdmin((db) => goLive(db, p.restaurantId, now(c)));
    if (emailConfigured()) {
      await asAdmin((db) => queueWelcomeEmail(db, p.restaurantId, publicBaseUrl(c)))
        .then((q) => q && kickOutbox())
        .catch((e) => console.error('welcome email', e));
    }
    return c.json({ ...out, message: 'You are live. Your next bill is a real tax invoice, numbered from 1.', wizard: await withTenant(p, (db) => wizardOf(db, p.restaurantId, p.outletId, on)) });
  });

  // ---------- readiness page (docs/onboarding-plan.md 11) ----------
  r.get('/setup/readiness', ...owner, (c) => {
    c.header('cache-control', 'no-store');
    return c.json({
      serverAddress: publicBaseUrl(c).replace(/\/+$/, ''),
      installerUrl: process.env.INSTALLER_URL?.trim() || null,
    });
  });
  /** A QR code that opens the "QR works" page: scan it with a phone to check the camera and the network. */
  r.get('/setup/qr-test.svg', ...owner, async (c) => {
    c.header('content-type', 'image/svg+xml');
    c.header('cache-control', 'no-store');
    return c.body(await QRCode.toString(`${publicBaseUrl(c).replace(/\/+$/, '')}/qr-ok`, { type: 'svg', margin: 2, errorCorrectionLevel: 'M' }));
  });

  return r;
}
