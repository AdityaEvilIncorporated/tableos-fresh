/** A sliding-window counter kept in memory (one per server instance; enough for brute-force and flood limits). */
export class Limiter {
  private hits = new Map<string, number[]>();
  constructor(
    readonly max: number,
    readonly windowMs: number,
  ) {}
  private recent(key: string, now: number) {
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length) this.hits.set(key, list);
    else this.hits.delete(key);
    return list;
  }
  /** True while the key has used up its allowance. */
  blocked(key: string, now = Date.now()) {
    return this.recent(key, now).length >= this.max;
  }
  hit(key: string, now = Date.now()) {
    const list = this.recent(key, now);
    list.push(now);
    this.hits.set(key, list);
    // Keep memory bounded under a flood of distinct keys.
    if (this.hits.size > 50_000) for (const k of [...this.hits.keys()].slice(0, 10_000)) this.hits.delete(k);
  }
  clear() {
    this.hits.clear();
  }
}

/** Wrong manager or owner approval PINs per staff member: 5 in 15 minutes, then wait. */
export const approverFailures = new Limiter(5, 15 * 60_000);
export const TOO_MANY_APPROVER_PINS = 'Too many wrong approval PINs. Wait 15 minutes, or ask the manager to sign in on this till.';
