/**
 * Token buckets (SPEC.md §10). A bucket holds up to `burst` tokens and
 * refills at `perSecond`; each request spends one. Short bursts pass, while the
 * long-run rate is capped.
 */
import type { Rate } from "../config.js";

export class TokenBucket {
  private tokens: number;
  private updatedAt: number;

  constructor(
    private readonly perSecond: number,
    private readonly burst: number,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = burst;
    this.updatedAt = now();
  }

  static of([perSecond, burst]: Rate, now?: () => number): TokenBucket {
    return new TokenBucket(perSecond, burst, now);
  }

  private refill(): void {
    const now = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.updatedAt) / 1000) * this.perSecond);
    this.updatedAt = now;
  }

  /** Spends a token if one is available. */
  take(): boolean {
    this.refill();
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  /** Returns a token that take() spent, for a request that turned out not to count. */
  giveBack(): void {
    this.refill();
    this.tokens = Math.min(this.burst, this.tokens + 1);
  }

  /** How long until the next token, for an ERROR's retry_after_ms. */
  retryAfterMs(): number {
    this.refill();
    return this.tokens >= 1 ? 0 : Math.ceil(((1 - this.tokens) / this.perSecond) * 1000);
  }

  /** True once the bucket is full again, so a keyed limiter can forget it. */
  get idle(): boolean {
    this.refill();
    return this.tokens >= this.burst;
  }
}

/** One bucket per key (an IP address, a conversation), forgetting idle keys. */
export class KeyedLimiter {
  private readonly buckets = new Map<string, TokenBucket>();

  constructor(
    private readonly rate: Rate,
    private readonly now: () => number = Date.now,
  ) {}

  bucket(key: string): TokenBucket {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = TokenBucket.of(this.rate, this.now);
      this.buckets.set(key, bucket);
    }
    return bucket;
  }

  take(key: string): boolean {
    return this.bucket(key).take();
  }

  /** Drops buckets that have refilled completely; call periodically. */
  prune(): void {
    for (const [key, bucket] of this.buckets) if (bucket.idle) this.buckets.delete(key);
  }

  get size(): number {
    return this.buckets.size;
  }
}
