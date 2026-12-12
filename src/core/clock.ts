/**
 * A clock that can be pinned for tests. It starts at `start` (or real time) and then
 * advances in real time, so durations still work while dates are controlled.
 */
export interface Clock {
  now(): Date;
  iso(): string;
  set(at: string | number | Date): void;
  reset(): void;
}

function toMs(at: string | number | Date): number {
  const ms = at instanceof Date ? at.getTime() : typeof at === 'number' ? at : Date.parse(at);
  if (!Number.isFinite(ms)) throw new RangeError(`Invalid time: ${String(at)}`);
  return ms;
}

export function createClock(start?: string | number | Date): Clock {
  let offset = start === undefined ? 0 : toMs(start) - Date.now();
  return {
    now: () => new Date(Date.now() + offset),
    iso() {
      return this.now().toISOString();
    },
    set(at) {
      offset = toMs(at) - Date.now();
    },
    reset() {
      offset = 0;
    },
  };
}

const IST_OFFSET_MS = 330 * 60 * 1000;

/** Asia/Kolkata calendar date (YYYY-MM-DD) of an instant. India has no DST. */
export function businessDate(at: Date): string {
  return new Date(at.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** Indian financial year as 4 digits: 1 Apr 2026 – 31 Mar 2027 is "2627". */
export function financialYear(at: Date): string {
  const [y, m] = businessDate(at).split('-').map(Number);
  const start = m >= 4 ? y : y - 1;
  return `${String(start % 100).padStart(2, '0')}${String((start + 1) % 100).padStart(2, '0')}`;
}
