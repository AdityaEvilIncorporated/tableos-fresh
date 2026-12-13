/** Table labels from ranges: "T1-T20, F1, P1-P4" -> T1..T20, F1, P1..P4 (docs/onboarding-plan.md 7.4). */
export const MAX_RANGE_LABELS = 200;

export type RangeResult = { ok: true; labels: string[] } | { ok: false; error: string };

export function parseRanges(text: string): RangeResult {
  const parts = text.split(/[,;\n]+/).map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return { ok: false, error: 'Enter tables like T1-T20 or T1, T2, P1-P4.' };
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const m = /^([A-Za-z]{0,4})(\d{1,3})\s*-\s*([A-Za-z]{0,4})(\d{1,3})$/.exec(part);
    let batch: string[];
    if (m) {
      const [, p1, a, p2, b] = m;
      if (p2 && p1.toUpperCase() !== p2.toUpperCase()) return { ok: false, error: `${part}: both ends need the same letters, like T1-T20.` };
      const from = Number(a);
      const to = Number(b);
      if (to < from) return { ok: false, error: `${part}: the second number must be bigger, like T1-T20.` };
      if (to - from + 1 > MAX_RANGE_LABELS) return { ok: false, error: `Add at most ${MAX_RANGE_LABELS} tables at once.` };
      batch = Array.from({ length: to - from + 1 }, (_, i) => `${p1.toUpperCase()}${from + i}`);
    } else if (/^[A-Za-z0-9-]{1,10}$/.test(part)) {
      batch = [part.toUpperCase()];
    } else {
      return { ok: false, error: `${part}: use 1 to 10 letters, digits or -, or a range like T1-T20.` };
    }
    for (const l of batch) {
      if (seen.has(l)) return { ok: false, error: `${l} is listed twice.` };
      seen.add(l);
      labels.push(l);
    }
    if (labels.length > MAX_RANGE_LABELS) return { ok: false, error: `Add at most ${MAX_RANGE_LABELS} tables at once.` };
  }
  return { ok: true, labels };
}

/** Indian mobile number to +91XXXXXXXXXX, or null. Accepts spaces, dashes, a leading 0, 91 or +91. */
export function normalisePhone(raw: string): string | null {
  const d = raw.replace(/[\s().-]/g, '');
  const m = /^(?:\+?91|0)?([6-9]\d{9})$/.exec(d);
  return m ? `+91${m[1]}` : null;
}
