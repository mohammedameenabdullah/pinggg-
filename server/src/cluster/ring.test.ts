import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HashRing } from "./ring.js";

const ACCOUNTS = Array.from({ length: 100_000 }, (_, i) => String(i + 1));

function owners(ring: HashRing): string[] {
  return ACCOUNTS.map((account) => ring.lookup(account)!);
}

describe("consistent hashing", () => {
  it("spreads accounts evenly over the routers", () => {
    const counts = new Map<string, number>();
    for (const owner of owners(new HashRing(["r1", "r2", "r3"]))) counts.set(owner, (counts.get(owner) ?? 0) + 1);
    for (const [router, count] of counts) {
      const share = count / ACCOUNTS.length;
      assert.ok(Math.abs(share - 1 / 3) < 0.05, `${router} owns ${(share * 100).toFixed(1)}%`);
    }
  });

  it("moves only about 1/n of the accounts when a router joins, all of them to the new router", () => {
    const before = owners(new HashRing(["r1", "r2", "r3"]));
    const after = owners(new HashRing(["r1", "r2", "r3", "r4"]));
    let moved = 0;
    for (let i = 0; i < ACCOUNTS.length; i++) {
      if (before[i] === after[i]) continue;
      moved++;
      assert.equal(after[i], "r4", "an account only ever moves to the router that joined");
    }
    const share = moved / ACCOUNTS.length;
    assert.ok(share > 0.2 && share < 0.3, `${(share * 100).toFixed(1)}% moved (ideal: 25%)`);

    // For contrast: hash mod n moves about n/(n+1) of them.
    const modMoved = ACCOUNTS.filter((account) => HashRing.hash(account) % 3 !== HashRing.hash(account) % 4).length / ACCOUNTS.length;
    assert.ok(modMoved > 0.7, `mod n moved ${(modMoved * 100).toFixed(1)}%`);
  });

  it("moves only the leaving router's accounts when one leaves", () => {
    const before = owners(new HashRing(["r1", "r2", "r3"]));
    const after = owners(new HashRing(["r1", "r3"]));
    for (let i = 0; i < ACCOUNTS.length; i++) {
      if (before[i] !== "r2") assert.equal(after[i], before[i]);
    }
  });

  it("is the same ring in every process, whatever order the routers are listed in", () => {
    const a = new HashRing(["r2", "r1", "r3"]);
    const b = new HashRing(["r3", "r2", "r1", "r1"]);
    assert.deepEqual(ACCOUNTS.slice(0, 1_000).map((x) => a.lookup(x)), ACCOUNTS.slice(0, 1_000).map((x) => b.lookup(x)));
    assert.ok(a.hasNodes(["r1", "r3", "r2"]));
    assert.equal(new HashRing([]).lookup("1"), null);
  });
});
