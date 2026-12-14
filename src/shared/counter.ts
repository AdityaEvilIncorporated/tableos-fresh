import { createHash } from 'node:crypto';

/**
 * Orders without a table (Wave 0 task 0.4). Each outlet has COUNTER_SLOTS hidden counter slots (tables.kind = 'counter',
 * made by PostgreSQL migration 064 and its outlets trigger). Their ids come from the outlet id, so the cloud and a Windows
 * app seeded on its own agree: md5('<outlet id>:counter:<n>') read as a uuid, as PostgreSQL's md5(...)::uuid does.
 */
export const COUNTER_SLOTS = 60;

export function counterSlotId(outletId: string, n: number): string {
  const h = createHash('md5').update(`${outletId}:counter:${n}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export function counterSlotRow(restaurantId: string, outletId: string, n: number) {
  return {
    id: counterSlotId(outletId, n), restaurant_id: restaurantId, outlet_id: outletId, label: `~${n}`, seats: 1,
    code: `~${outletId.replace(/-/g, '')}-${n}`, position: 100000 + n, kind: 'counter',
  };
}
