import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Backoff } from "./backoff.js";

describe("Backoff (full jitter, SPEC.md §8)", () => {
  it("doubles the ceiling each attempt up to the cap, and picks uniformly below it", () => {
    const backoff = new Backoff({ baseMs: 100, capMs: 1_000 }, () => 0.5);
    assert.deepEqual([1, 2, 3, 4, 5, 6].map(() => backoff.next()), [50, 100, 200, 400, 500, 500]);
  });

  it("can return anything from zero to the ceiling", () => {
    assert.equal(new Backoff({ baseMs: 100, capMs: 1_000 }, () => 0).next(), 0);
    assert.equal(new Backoff({ baseMs: 100, capMs: 1_000 }, () => 0.999).next(), 99);
  });

  it("never waits less than the server's retry hint", () => {
    const backoff = new Backoff({ baseMs: 100, capMs: 1_000 }, () => 0);
    assert.equal(backoff.next(750), 750);
  });

  it("starts over after a reset", () => {
    const backoff = new Backoff({ baseMs: 100, capMs: 1_000 }, () => 0.5);
    backoff.next();
    backoff.next();
    backoff.reset();
    assert.equal(backoff.next(), 50);
  });

  it("spreads simultaneous reconnects out instead of synchronising them", () => {
    const delays = Array.from({ length: 1_000 }, () => new Backoff({ baseMs: 1_000, capMs: 30_000 }).next());
    const buckets = new Array(10).fill(0);
    for (const delay of delays) buckets[Math.min(9, Math.floor(delay / 100))]++;
    assert.ok(Math.max(...buckets) < 200, `no 100 ms slot gets more than a fifth of the clients: ${buckets}`);
  });
});
