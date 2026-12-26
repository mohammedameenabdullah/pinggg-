import assert from "node:assert/strict";
import { sign, verify, createPublicKey } from "node:crypto";
import { describe, it } from "node:test";
import { deviceKey } from "./seed.js";

describe("load generator device keys", () => {
  it("derives the same Ed25519 key for the same device every time", () => {
    const a = deviceKey("load", 7);
    const b = deviceKey("load", 7);
    assert.ok(a.publicKey.equals(b.publicKey));
    assert.equal(a.publicKey.length, 32);
    assert.ok(!deviceKey("load", 8).publicKey.equals(a.publicKey));
    assert.ok(!deviceKey("other", 7).publicKey.equals(a.publicKey));
  });

  it("signs what the server verifies with the stored public key", () => {
    const { privateKey, publicKey } = deviceKey("load", 1);
    const signature = sign(null, Buffer.from("transcript"), privateKey);
    const stored = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey.toString("base64url") }, format: "jwk" });
    assert.ok(verify(null, Buffer.from("transcript"), stored, signature));
  });
});
