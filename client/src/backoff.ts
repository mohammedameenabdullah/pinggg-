/**
 * Reconnect delays with exponential backoff and "full jitter" (SPEC.md §8):
 *
 *   delay = random(0, min(cap, base × 2^attempt)), never less than a server's retry_after_ms
 *
 * Without jitter, every client that lost its connection at the same moment
 * (a server restart) would retry at the same moments too, in synchronised
 * waves. Spreading each retry uniformly over the whole interval breaks that up.
 */
export interface BackoffOptions {
  baseMs: number;
  capMs: number;
}

export const DEFAULT_BACKOFF: BackoffOptions = { baseMs: 500, capMs: 30_000 };

export class Backoff {
  private attempt = 0;

  constructor(
    private readonly options: BackoffOptions = DEFAULT_BACKOFF,
    private readonly random: () => number = Math.random,
  ) {}

  /** The delay before the next attempt. */
  next(minimumMs = 0): number {
    const ceiling = Math.min(this.options.capMs, this.options.baseMs * 2 ** this.attempt);
    this.attempt = Math.min(this.attempt + 1, 30);
    return Math.max(minimumMs, Math.floor(this.random() * ceiling));
  }

  /** After a connection has stayed healthy for a while, start over from the base. */
  reset(): void {
    this.attempt = 0;
  }

  get attempts(): number {
    return this.attempt;
  }
}
