const IST_TIMEZONE = 'Asia/Kolkata';

const istPartsFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: IST_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

export interface Clock {
  now(): Date;
  iso(): string;
  set(value: Date | string | number): void;
  reset(): void;
  businessDate(date?: Date): string;
  formatDate(date?: Date): string;
  formatTime(date?: Date): string;
  financialYear(date?: Date): string;
}

function toTimestamp(value: Date | string | number): number {
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  if (Number.isNaN(ms)) {
    throw new RangeError(`Invalid date value: ${String(value)}`);
  }
  return ms;
}

function getIstParts(date: Date): {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
} {
  const parts = istPartsFormatter.formatToParts(date);
  const map: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = part.value;
    }
  }
  // Some ICU builds emit "24" for midnight in 24-hour mode; normalize to "00".
  const hour = map.hour === '24' ? '00' : (map.hour ?? '00');
  return {
    year: map.year ?? '1970',
    month: map.month ?? '01',
    day: map.day ?? '01',
    hour,
    minute: map.minute ?? '00',
  };
}

/**
 * Returns the Asia/Kolkata business date as YYYY-MM-DD.
 */
export function toBusinessDate(date: Date): string {
  const { year, month, day } = getIstParts(date);
  return `${year}-${month}-${day}`;
}

/**
 * Formats a Date in Asia/Kolkata as DD-MM-YYYY.
 */
export function formatIstDate(date: Date): string {
  const { year, month, day } = getIstParts(date);
  return `${day}-${month}-${year}`;
}

/**
 * Formats a Date in Asia/Kolkata as 24-hour HH:mm.
 */
export function formatIstTime(date: Date): string {
  const { hour, minute } = getIstParts(date);
  return `${hour}:${minute}`;
}

/**
 * Computes the 4-digit Indian Financial Year (1 April to 31 March) in Asia/Kolkata.
 * Example: 1 Apr 2026 to 31 Mar 2027 -> "2627".
 */
export function toFinancialYear(date: Date): string {
  const { year, month } = getIstParts(date);
  const y = Number(year);
  const m = Number(month);
  const startYear = m >= 4 ? y : y - 1;
  const endYear = startYear + 1;
  return `${String(startYear % 100).padStart(2, '0')}${String(endYear % 100).padStart(2, '0')}`;
}

/**
 * Creates a clock that starts at `initialNow` (or system time) and advances in real time.
 * Call `set()` to jump to a new time, or `reset()` to return to real system time.
 */
export function createClock(initialNow?: Date | string | number): Clock {
  let offsetMs = initialNow !== undefined ? toTimestamp(initialNow) - Date.now() : 0;

  const now = (): Date => new Date(Date.now() + offsetMs);

  return {
    now,
    iso(): string {
      return now().toISOString();
    },
    set(value: Date | string | number): void {
      offsetMs = toTimestamp(value) - Date.now();
    },
    reset(): void {
      offsetMs = 0;
    },
    businessDate(date?: Date): string {
      return toBusinessDate(date ?? now());
    },
    formatDate(date?: Date): string {
      return formatIstDate(date ?? now());
    },
    formatTime(date?: Date): string {
      return formatIstTime(date ?? now());
    },
    financialYear(date?: Date): string {
      return toFinancialYear(date ?? now());
    },
  };
}

export const systemClock: Clock = createClock();
