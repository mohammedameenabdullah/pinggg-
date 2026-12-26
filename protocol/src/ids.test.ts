import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { authTranscript, bytesEqual, directConversationId, primaryDevice, toHex, uuidv7 } from "./ids.js";

describe("uuidv7", () => {
  it("sets the version and variant bits and embeds the time", () => {
    const now = 1_790_000_000_123;
    const id = uuidv7(now);
    assert.equal(id.length, 16);
    assert.equal(id[6] >> 4, 7);
    assert.equal(id[8] >> 6, 0b10);
    const view = new DataView(id.buffer);
    assert.equal(view.getUint16(0) * 2 ** 32 + view.getUint32(2), now);
  });

  it("sorts by creation time", () => {
    const earlier = toHex(uuidv7(1_000_000));
    const later = toHex(uuidv7(1_000_001));
    assert.ok(earlier < later);
  });

  it("doesn't repeat", () => {
    const seen = new Set(Array.from({ length: 10_000 }, () => toHex(uuidv7(5))));
    assert.equal(seen.size, 10_000);
  });
});

describe("directConversationId", () => {
  it("is the same from both sides and 16 bytes long", () => {
    const ab = directConversationId(3n, 900n);
    assert.equal(ab.length, 16);
    assert.ok(bytesEqual(ab, directConversationId(900n, 3n)));
  });

  it("differs between pairs", () => {
    assert.ok(!bytesEqual(directConversationId(1n, 2n), directConversationId(1n, 3n)));
  });
});

describe("authTranscript", () => {
  it("lays out the prefix, nonce, account, and device exactly as SPEC.md §4 says", () => {
    const nonce = new Uint8Array(32).fill(0xab);
    const bytes = authTranscript(nonce, 0x0102030405060708n, 0x0a0b0c0d);
    const prefix = new TextEncoder().encode("ncp/2 auth");
    assert.deepEqual(bytes.subarray(0, prefix.length), prefix);
    assert.equal(bytes[prefix.length], 0);
    assert.deepEqual(bytes.subarray(prefix.length + 1, prefix.length + 33), nonce);
    assert.equal(toHex(bytes.subarray(prefix.length + 33)), "01020304050607080a0b0c0d");
  });

  it("rejects a nonce of the wrong size", () => {
    assert.throws(() => authTranscript(new Uint8Array(16), 1n, 1), RangeError);
  });
});

describe("primaryDevice", () => {
  it("is the lowest-numbered current device, in any order", () => {
    const devices = [{ deviceId: 7 }, { deviceId: 5 }, { deviceId: 6 }];
    assert.equal(primaryDevice(devices), devices[1]);
    assert.equal(primaryDevice([]), undefined);
  });
});
