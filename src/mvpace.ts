/**
 * The one MV pace of the extension. The scan queue, the import and the record and note sync all
 * call Master Vault through it, so that they never hit MV at once: one call each `wait`, the
 * wait doubled on a 429 (up to `max`) and back to `base` after a call that MV answered well.
 */

export const mvPace = { base: 5_000, max: 120_000, tries429: 8 } as const;

export class MvPacer {
  /** The wait before the next MV call (ms). */
  wait: number;
  /** The start time of the last MV call (ms), or 0. */
  lastMv = 0;
  private readonly base: number;
  private readonly max: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** The turns wait one after the other, so that two callers never take the same gap. */
  private chain: Promise<void> = Promise.resolve();

  constructor(
    now: () => number,
    sleep: (ms: number, signal?: AbortSignal) => Promise<void>,
    limits: { base: number; max: number } = mvPace,
  ) {
    this.now = now;
    this.sleep = sleep;
    this.base = limits.base;
    this.max = limits.max;
    this.wait = limits.base;
  }

  /** Turn waits until the gap since the last MV call has passed, then takes the turn. */
  turn(signal?: AbortSignal): Promise<void> {
    const mine = this.chain.then(async () => {
      const gap = this.lastMv + this.wait - this.now();
      if (this.lastMv > 0 && gap > 0) {
        await this.sleep(gap, signal);
      }
      signal?.throwIfAborted();
      this.lastMv = this.now();
    });
    this.chain = mine.catch(() => undefined);
    return mine;
  }

  /** Slow doubles the wait after a 429 (at least the Retry-After), up to the most. */
  slow(retryAfterMs: number | null): void {
    this.wait = Math.min(Math.max(this.wait * 2, retryAfterMs ?? 0), this.max);
  }

  /** Fast goes back to the normal wait after a call that MV answered well. */
  fast(): void {
    this.wait = this.base;
  }
}
