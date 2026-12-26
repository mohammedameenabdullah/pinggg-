/**
 * Tests for the end-to-end encryption library. The property tests run many
 * seeded random conversations with messages reordered, dropped, and replayed:
 * every message that arrives must decrypt exactly once, every replay must be
 * rejected, and the session must keep working afterwards.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSignedPrekey, fingerprintDigits, pad, safetyNumber, signDeviceList, unpad, verifyDeviceList, verifySignedPrekey } from "./misc.js";
import { concat, ed25519KeyPair, equal, open, random, seal, text, x25519KeyPair, type Bytes } from "./primitives.js";
import { MAX_SKIP, ratchetDecrypt, ratchetEncrypt, type RatchetState } from "./ratchet.js";
import { distributionOf, groupDecrypt, groupEncrypt, installSenderKey, newSenderKey } from "./senderKeys.js";
import { decryptPairwise, emptySessions, encryptPairwise, startSession, type DeviceSessions, type OwnPrekeys } from "./sessions.js";
import { x3dhInitiate, x3dhRespond } from "./x3dh.js";

/** mulberry32: a small seeded PRNG, so a failing trial can be replayed. */
function prng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

const decoder = new TextDecoder();
const AD = text("test associated data");
/** Seeded conversations per property test. Set NCP_PROPERTY_RUNS (e.g. 1000) for a heavier run. */
const RUNS = Number(process.env.NCP_PROPERTY_RUNS ?? 60);

// ---- A device with keys, as the session layer sees it ------------------------------------

class Device {
  identity = ed25519KeyPair();
  signedPrekey = createSignedPrekey(1, this.identity.secretKey);
  oneTime = new Map<number, ReturnType<typeof x25519KeyPair>>([[7, x25519KeyPair()]]);
  sessions = new Map<Device, DeviceSessions>();

  prekeys: OwnPrekeys = {
    signedPrekey: (keyId) => (keyId === this.signedPrekey.keyId ? this.signedPrekey : null),
    oneTimePrekey: (keyId) => this.oneTime.get(keyId)?.secretKey ?? null,
  };

  bundle(withOneTime = true) {
    const [keyId, pair] = [...this.oneTime][0] ?? [];
    return {
      identityKey: this.identity.publicKey,
      signedPrekey: this.signedPrekey,
      oneTimePrekey: withOneTime && pair ? { keyId: keyId!, publicKey: pair.publicKey } : undefined,
    };
  }

  sessionWith(other: Device): DeviceSessions {
    let sessions = this.sessions.get(other);
    if (!sessions) this.sessions.set(other, (sessions = emptySessions()));
    return sessions;
  }

  send(to: Device, message: string): Bytes {
    const sessions = this.sessionWith(to);
    if (!sessions.current) startSession(sessions, this.identity.secretKey, to.bundle());
    return encryptPairwise(sessions, text(message), AD);
  }

  receive(from: Device, bytes: Bytes): string {
    const result = decryptPairwise(this.sessionWith(from), this.identity.secretKey, this.prekeys, from.identity.publicKey, bytes, AD);
    if (result.usedOneTimePrekey) this.oneTime.delete(result.usedOneTimePrekey);
    return decoder.decode(result.plaintext);
  }
}

// ---- Primitives, padding, signatures, safety numbers ------------------------------------------

describe("primitives and helpers", () => {
  it("authenticated encryption detects any change to the ciphertext or associated data", () => {
    const key = random(32);
    const sealed = seal(key, "test", text("secret"), AD);
    assert.equal(decoder.decode(open(key, "test", sealed, AD)), "secret");
    const flipped = Uint8Array.from(sealed);
    flipped[0] ^= 1;
    assert.throws(() => open(key, "test", flipped, AD));
    assert.throws(() => open(key, "test", sealed, text("other data")));
    assert.throws(() => open(random(32), "test", sealed, AD));
  });

  it("pads to multiples of 160 bytes and unpads exactly", () => {
    for (let size = 0; size <= 400; size++) {
      const plaintext = random(size);
      const padded = pad(plaintext);
      assert.equal(padded.length % 160, 0);
      assert.ok(padded.length > size);
      assert.ok(equal(unpad(padded), plaintext));
    }
    assert.throws(() => unpad(new Uint8Array(160)));
  });

  it("verifies signed prekeys only against the identity that signed them", () => {
    const identity = ed25519KeyPair();
    const prekey = createSignedPrekey(3, identity.secretKey);
    assert.ok(verifySignedPrekey(3, prekey.publicKey, prekey.signature, identity.publicKey));
    assert.ok(!verifySignedPrekey(4, prekey.publicKey, prekey.signature, identity.publicKey));
    assert.ok(!verifySignedPrekey(3, prekey.publicKey, prekey.signature, ed25519KeyPair().publicKey));
  });

  it("accepts a device list only with the account key's signature, for the right account", () => {
    const account = ed25519KeyPair();
    const signed = signDeviceList({ accountId: 42n, version: 3, devices: [{ deviceId: 1, signingKey: account.publicKey }] }, account.secretKey);
    assert.equal(verifyDeviceList(signed, account.publicKey, 42n)?.version, 3);
    assert.equal(verifyDeviceList(signed, account.publicKey, 43n), null, "replayed for another account");
    assert.equal(verifyDeviceList(signed, ed25519KeyPair().publicKey, 42n), null, "signed by someone else");
    const tampered = { ...signed, list: Uint8Array.from(signed.list) };
    tampered.list[tampered.list.length - 1] ^= 1;
    assert.equal(verifyDeviceList(tampered, account.publicKey, 42n), null);
  });

  it("gives both people the same 60-digit safety number, which changes with either key", () => {
    const a = { accountId: 5n, accountKey: ed25519KeyPair().publicKey };
    const b = { accountId: 9n, accountKey: ed25519KeyPair().publicKey };
    const number = safetyNumber(a, b);
    assert.equal(number, safetyNumber(b, a));
    assert.match(number, /^(\d{5} ){11}\d{5}$/);
    assert.notEqual(number, safetyNumber(a, { ...b, accountKey: ed25519KeyPair().publicKey }));
    assert.equal(fingerprintDigits(a.accountKey, a.accountId).length, 30);
  });
});

// ---- X3DH -----------------------------------------------------------------------------------

describe("X3DH", () => {
  it("gives both sides the same secret, with or without a one-time prekey", () => {
    for (const withOneTime of [true, false]) {
      const alice = new Device();
      const bob = new Device();
      const bundle = bob.bundle(withOneTime);
      const started = x3dhInitiate(alice.identity.secretKey, bundle);
      const oneTimeSecret = withOneTime ? bob.oneTime.get(started.oneTimePrekeyId)!.secretKey : null;
      const responded = x3dhRespond(bob.identity.secretKey, bob.signedPrekey.secretKey, oneTimeSecret, alice.identity.publicKey, started.baseKey);
      assert.ok(equal(started.sharedSecret, responded));
    }
  });

  it("refuses a signed prekey that its identity key didn't sign", () => {
    const bob = new Device();
    const forged = { ...bob.bundle(), signedPrekey: { ...createSignedPrekey(1, ed25519KeyPair().secretKey) } };
    assert.throws(() => x3dhInitiate(new Device().identity.secretKey, forged), /signature/);
  });

  it("derives a different secret when the claimed identity is wrong (so impersonation fails)", () => {
    const alice = new Device();
    const bob = new Device();
    const started = x3dhInitiate(alice.identity.secretKey, bob.bundle(false));
    const mallory = ed25519KeyPair();
    const responded = x3dhRespond(bob.identity.secretKey, bob.signedPrekey.secretKey, null, mallory.publicKey, started.baseKey);
    assert.ok(!equal(started.sharedSecret, responded));
  });
});

// ---- Double Ratchet through the session layer ------------------------------------------------

describe("Double Ratchet sessions", () => {
  it(`survives random reordering, loss, and replays (${RUNS} seeded conversations of 40 messages)`, () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const next = prng(seed);
      const alice = new Device();
      const bob = new Device();
      // Alice opens; Bob must receive before he has a sending chain.
      assert.equal(bob.receive(alice, alice.send(bob, "hello")), "hello");

      type Flight = { from: Device; to: Device; bytes: Bytes; text: string };
      const inFlight: Flight[] = [];
      const delivered = new Set<string>();
      const dropped = new Set<string>();
      for (let i = 0; i < 40; i++) {
        const [from, to] = next() < 0.5 ? [alice, bob] : [bob, alice];
        const label = `${seed}-${i}`;
        inFlight.push({ from, to, bytes: from.send(to, label), text: label });
        // Deliver a random message from the ones in flight, now and then.
        while (inFlight.length && next() < 0.6) {
          const flight = inFlight.splice(Math.floor(next() * inFlight.length), 1)[0];
          if (next() < 0.1) {
            dropped.add(flight.text); // lost on the way
            continue;
          }
          assert.equal(flight.to.receive(flight.from, flight.bytes), flight.text, `seed ${seed}`);
          delivered.add(flight.text);
          if (next() < 0.15) assert.throws(() => flight.to.receive(flight.from, flight.bytes), Error, `seed ${seed}: a replay must be rejected`);
        }
      }
      for (const flight of inFlight.sort(() => next() - 0.5)) {
        assert.equal(flight.to.receive(flight.from, flight.bytes), flight.text, `seed ${seed}: late delivery`);
      }
      // Both directions still work after everything.
      assert.equal(alice.receive(bob, bob.send(alice, "still there?")), "still there?");
      assert.equal(bob.receive(alice, alice.send(bob, "yes")), "yes");
    }
  });

  it("uses a one-time prekey once, and only once", () => {
    const alice = new Device();
    const bob = new Device();
    const first = alice.send(bob, "one");
    const second = alice.send(bob, "two"); // still a PrekeyMessage: bob hasn't answered
    assert.equal(bob.receive(alice, second), "two");
    assert.equal(bob.oneTime.size, 0, "the one-time prekey is gone");
    assert.equal(bob.receive(alice, first), "one", "the earlier message of the same session still decrypts");
  });

  it("converges when both devices start a session at the same time", () => {
    const alice = new Device();
    const bob = new Device();
    bob.oneTime.set(8, x25519KeyPair());
    alice.oneTime.set(9, x25519KeyPair());
    const fromAlice = alice.send(bob, "hi bob");
    const fromBob = bob.send(alice, "hi alice");
    assert.equal(bob.receive(alice, fromAlice), "hi bob");
    assert.equal(alice.receive(bob, fromBob), "hi alice");
    for (let round = 0; round < 3; round++) {
      assert.equal(bob.receive(alice, alice.send(bob, `a${round}`)), `a${round}`);
      assert.equal(alice.receive(bob, bob.send(alice, `b${round}`)), `b${round}`);
    }
  });

  it("rejects tampering without damaging the session", () => {
    const alice = new Device();
    const bob = new Device();
    bob.receive(alice, alice.send(bob, "setup"));
    const message = alice.send(bob, "intact");
    const tampered = Uint8Array.from(message);
    tampered[tampered.length - 3] ^= 0x40;
    assert.throws(() => bob.receive(alice, tampered));
    assert.equal(bob.receive(alice, message), "intact");
  });

  it(`refuses to skip more than ${MAX_SKIP} messages in one go, without damaging the session`, () => {
    const alice = new Device();
    const bob = new Device();
    bob.receive(alice, alice.send(bob, "setup"));
    alice.receive(bob, bob.send(alice, "answer")); // from here on, plain ratchet messages
    const queued = Array.from({ length: MAX_SKIP + 1 }, (_, i) => alice.send(bob, `skipped ${i}`));
    assert.throws(() => bob.receive(alice, alice.send(bob, "too far")), /no session can decrypt/);
    assert.equal(bob.receive(alice, queued[5]), "skipped 5", "messages within reach still decrypt");
  });

  it("recovers after a compromise: a stolen state stops working after one round trip", () => {
    const alice = new Device();
    const bob = new Device();
    bob.receive(alice, alice.send(bob, "setup"));
    alice.receive(bob, bob.send(alice, "ack"));
    const stolen: RatchetState = structuredClone(bob.sessionWith(alice).current!.ratchet); // an attacker copies bob's state

    const m1 = alice.send(bob, "before the round trip");
    const header = (bytes: Bytes) => {
      const ratchet = decodePairwise(bytes);
      return { header: { ratchetKey: ratchet.ratchetKey, previousCounter: ratchet.previousCounter, counter: ratchet.counter }, ciphertext: ratchet.ciphertext };
    };
    const one = header(m1);
    assert.equal(decoder.decode(ratchetDecrypt(stolen, one.header, one.ciphertext, AD)), "before the round trip", "the thief can read this one");
    bob.receive(alice, m1);

    alice.receive(bob, bob.send(alice, "reply")); // a full DH ratchet step with keys the thief doesn't have
    const m2 = header(alice.send(bob, "after the round trip"));
    assert.throws(() => ratchetDecrypt(stolen, m2.header, m2.ciphertext, AD), Error, "but not this one");
  });

  it("can't send from the responder side before it has received", () => {
    const state: RatchetState = { dhs: { secretKey: "", publicKey: "" }, dhr: null, rk: "", cks: null, ckr: null, ns: 0, nr: 0, pn: 0, skipped: {}, skippedOrder: [] };
    assert.throws(() => ratchetEncrypt(state, text("x"), AD), /no sending chain/);
  });
});

import { fromBinary } from "@bufbuild/protobuf";
import { PairwiseMessageSchema } from "@network-chat/protocol";

function decodePairwise(bytes: Bytes) {
  const message = fromBinary(PairwiseMessageSchema, bytes);
  if (message.kind.case === "ratchet") return message.kind.value;
  if (message.kind.case === "prekey") return message.kind.value.message!;
  throw new Error("empty message");
}

// ---- Sender keys --------------------------------------------------------------------------------

describe("sender keys", () => {
  const groupAd = (i: number) => concat(text("group"), Uint8Array.of(i & 0xff));

  it(`survives random reordering, loss, and replays for every member (${RUNS} seeded runs)`, () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const next = prng(seed);
      const own = newSenderKey();
      const members = [0, 1, 2].map(() => installSenderKey(distributionOf(own)));
      const sent = Array.from({ length: 30 }, (_, i) => ({ i, bytes: groupEncrypt(own, text(`m${i}`), groupAd(i)) }));
      for (const member of members) {
        const order = [...sent].sort(() => next() - 0.5);
        for (const { i, bytes } of order) {
          if (next() < 0.1) continue; // lost
          assert.equal(decoder.decode(groupDecrypt(member, bytes, groupAd(i))), `m${i}`, `seed ${seed}`);
          if (next() < 0.15) assert.throws(() => groupDecrypt(member, bytes, groupAd(i)), Error, `seed ${seed}: replay`);
        }
      }
    }
  });

  it("rejects a message another member forged with the shared chain key", () => {
    const own = newSenderKey();
    const member = installSenderKey(distributionOf(own));
    const forger = structuredClone(own);
    forger.signingSecret = newSenderKey().signingSecret; // same chain, different signing key
    assert.throws(() => groupDecrypt(member, groupEncrypt(forger, text("fake"), groupAd(0)), groupAd(0)), /signature/);
  });

  it("can't read messages sent before the key was handed over", () => {
    const own = newSenderKey();
    const early = groupEncrypt(own, text("before you joined"), groupAd(0));
    const newcomer = installSenderKey(distributionOf(own)); // handed over at iteration 1
    assert.throws(() => groupDecrypt(newcomer, early, groupAd(0)));
    assert.equal(decoder.decode(groupDecrypt(newcomer, groupEncrypt(own, text("welcome"), groupAd(1)), groupAd(1))), "welcome");
  });

  it("a rotated key locks out a member who left", () => {
    const old = newSenderKey();
    const leaver = installSenderKey(distributionOf(old));
    const rotated = newSenderKey(); // what remaining members do when someone leaves
    assert.throws(() => groupDecrypt(leaver, groupEncrypt(rotated, text("after you left"), groupAd(0)), groupAd(0)), /different sender key/);
  });
});
