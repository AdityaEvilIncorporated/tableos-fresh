import type pg from 'pg';
import { invalid, notFound } from '../core/errors.ts';
import { TAX_REGIMES, isTaxRegime, type TaxRegime } from '../core/tax.ts';
import { recordAdminAudit, type AdminActor } from './admin-audit.ts';

type Db = Pick<pg.PoolClient, 'query'>;
const GSTIN = /^[0-9]{2}[A-Z0-9]{13}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const REGIME_NAMES: Record<TaxRegime, string> = {
  regular: 'Regular GST (tax invoice)',
  composition: 'Composition scheme (bill of supply, no GST charged)',
  unregistered: 'Not registered for GST (bill of supply, no GST charged)',
};

export async function readTaxSettings(db: Db, restaurantId: string) {
  if (!UUID.test(restaurantId)) throw notFound('This restaurant does not exist.');
  const r = (await db.query(`SELECT id, name, gstin, tax_regime FROM restaurants WHERE id = $1`, [restaurantId])).rows[0];
  if (!r) throw notFound('This restaurant does not exist.');
  const regime: TaxRegime = isTaxRegime(r.tax_regime) ? r.tax_regime : 'regular';
  return { restaurantId: r.id as string, name: r.name as string, gstin: (r.gstin ?? null) as string | null, taxRegime: regime, regimes: TAX_REGIMES.map((k) => ({ key: k, name: REGIME_NAMES[k] })) };
}

/**
 * Control center: change a restaurant's GST regime. New bills use it at once (the hub at its next sync);
 * issued bills keep the regime they were issued under. Regular and composition need a GSTIN.
 */
export async function setTaxRegime(db: Db, restaurantId: string, body: Record<string, unknown>, actor: AdminActor, now: Date) {
  const before = await readTaxSettings(db, restaurantId);
  const fields: Record<string, string> = {};
  if (!isTaxRegime(body.taxRegime)) fields.taxRegime = 'Choose Regular GST, Composition scheme or Not registered for GST.';
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!reason || reason.length > 200) fields.reason = 'Enter a reason of up to 200 characters.';
  const gstinIn = typeof body.gstin === 'string' ? body.gstin.trim().toUpperCase() : undefined;
  const regime = body.taxRegime as TaxRegime;
  const gstin = regime === 'unregistered' ? before.gstin : gstinIn || before.gstin;
  if (isTaxRegime(regime) && regime !== 'unregistered' && !(gstin && GSTIN.test(gstin))) {
    fields.gstin = 'Regular GST and composition need a 15-character GSTIN, like 29ABCDE1234F1Z5.';
  }
  if (Object.keys(fields).length) throw invalid(fields);
  // An unregistered restaurant prints no GSTIN (src/escpos/documents.ts), so its GSTIN is kept for the record.
  await db.query(`UPDATE restaurants SET tax_regime = $2, gst_registered = $3, gstin = $4, updated_at = now() WHERE id = $1`, [
    restaurantId, regime, regime !== 'unregistered', gstin,
  ]);
  await recordAdminAudit(db, {
    actor,
    action: 'restaurant.tax_regime',
    restaurantId,
    target: before.name,
    summary: `${before.name}: GST regime ${before.taxRegime} → ${regime}. Reason: ${reason}.`,
    details: { from: before.taxRegime, to: regime, gstin, reason },
    at: now,
  });
  return readTaxSettings(db, restaurantId);
}
