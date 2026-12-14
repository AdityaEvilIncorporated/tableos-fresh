/** What the Windows app's Updates screen shows (Wave 0 task 0.6). No server-only imports. */

export type UpdateStage =
  /** Not the Windows app, or a build without an update key. */
  | 'disabled'
  | 'idle'
  | 'checking'
  | 'up_to_date'
  /** A newer version exists, but the rollout has not reached this restaurant yet. */
  | 'not_yet'
  | 'downloading'
  /** Downloaded and checked; installs when the outlet is quiet. */
  | 'waiting'
  | 'installing'
  | 'error';

export interface UpdateStatusView {
  current: string;
  stage: UpdateStage;
  message: string;
  available: string | null;
  /** 0 to 100 while downloading. */
  progress: number | null;
  lastCheckAt: string | null;
  /** Why it cannot install right now (open shift, unsent print jobs, open orders, recent billing). */
  blockers: string[];
  /** Release notes of the versions this PC installed, newest first. */
  notes: { version: string; text: string }[];
  /** Set once after an update: the screen to show is the release notes of this version. */
  showNotesFor: string | null;
  rolledBack: { from: string; to: string; at: string; reason: string } | null;
}

/** Release notes as plain text: the update feed may give HTML (GitHub) or Markdown (latest.yml). */
export function notesText(raw: unknown): string {
  const one = (x: unknown): string => {
    if (typeof x === 'string') return x;
    if (x && typeof x === 'object' && 'note' in x) return one((x as { note: unknown }).note);
    return '';
  };
  const text = Array.isArray(raw) ? raw.map(one).join('\n\n') : one(raw);
  return text
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\s*li[^>]*>/gi, '\n- ')
    .replace(/<\/\s*(p|h[1-6]|ul|ol|div)\s*>/gi, '\n')
    .replace(/<\s*h([1-6])[^>]*>/gi, (_m, n: string) => `\n${'#'.repeat(Number(n))} `)
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 20_000);
}
