import pg from 'pg';

/**
 * Connect this PC is refused while the outlet has open work. Earlier test runs leave plenty on DEMO,
 * so close it out (as an owner would in the browser POS) and release any earlier test hub.
 */
export default async function hubSetup() {
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    const o = (await db.query(`SELECT id, restaurant_id FROM outlets WHERE code = 'DEMO'`)).rows[0];
    if (!o) throw new Error('Seed the database first: the DEMO outlet is missing.');
    await db.query('BEGIN');
    await db.query(`UPDATE restaurants SET status = 'active' WHERE id = $1`, [o.restaurant_id]);
    await db.query(`UPDATE outlets SET hub_terminal_id = NULL WHERE id = $1`, [o.id]);
    await db.query(`UPDATE terminals SET revoked_at = now() WHERE outlet_id = $1 AND kind = 'hub' AND revoked_at IS NULL`, [o.id]);
    await db.query(`UPDATE bills SET status = 'void', void_reason = 'Closed before hub tests' WHERE outlet_id = $1 AND status = 'unpaid'`, [o.id]);
    await db.query(`UPDATE orders SET status = 'cancelled', updated_at = now() WHERE outlet_id = $1 AND status IN ('open', 'billed')`, [o.id]);
    await db.query(
      `UPDATE shifts SET closed_at = now(), counted_paise = 0, expected_paise = 0, difference_paise = 0 WHERE outlet_id = $1 AND closed_at IS NULL`,
      [o.id],
    );
    await db.query(`UPDATE qr_orders SET status = 'rejected', decided_at = now() WHERE outlet_id = $1 AND status = 'pending'`, [o.id]);
    await db.query('COMMIT');
  } finally {
    await db.end();
  }
}
