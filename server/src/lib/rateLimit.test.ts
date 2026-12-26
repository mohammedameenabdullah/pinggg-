import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { KeyedLimiter, TokenBucket } from "./rateLimit.js";

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

describe("TokenBucket", () => {
  it("allows a burst, then refills at the configured rate", () => {
    const time = clock();
    const bucket = new TokenBucket(2, 3, time.now); // 2/s, burst 3
    assert.deepEqual([bucket.take(), bucket.take(), bucket.take(), bucket.take()], [true, true, true, false]);
    assert.equal(bucket.retryAfterMs(), 500);
    time.advance(500);
    assert.equal(bucket.take(), true);
    assert.equal(bucket.take(), false);
  });

  it("never stores more than the burst", () => {
    const time = clock();
    const bucket = new TokenBucket(10, 2, time.now);
    time.advance(60_000);
    assert.deepEqual([bucket.take(), bucket.take(), bucket.take()], [true, true, false]);
  });
});

describe("a token given back", () => {
  it("can be spent again, without ever going past the burst", () => {
    const time = clock();
    const bucket = new TokenBucket(0.001, 2, time.now);
    for (let i = 0; i < 10; i++) {
      assert.equal(bucket.take(), true);
      bucket.giveBack();
    }
    bucket.giveBack();
    assert.deepEqual([bucket.take(), bucket.take(), bucket.take()], [true, true, false]);
  });
});

describe("KeyedLimiter", () => {
  it("keeps a separate bucket per key and forgets idle ones", () => {
    const time = clock();
    const limiter = new KeyedLimiter([1, 1], time.now);
    assert.equal(limiter.take("10.0.0.1"), true);
    assert.equal(limiter.take("10.0.0.1"), false);
    assert.equal(limiter.take("10.0.0.2"), true);
    assert.equal(limiter.size, 2);
    time.advance(1_000);
    limiter.prune();
    assert.equal(limiter.size, 0);
  });
});
