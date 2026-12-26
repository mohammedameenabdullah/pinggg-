import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { Bye_Reason, encodeFrame, FrameType, ProtocolError_Code } from "@network-chat/protocol";
import { TestDevice } from "../test-support/device.js";
import { Harness, needsDatabase } from "../test-support/harness.js";

describe("connection lifecycle (SPEC.md §4, §7, §8)", { skip: needsDatabase }, () => {
  let h: Harness;
  let alice: TestDevice;
  before(async () => {
    h = await Harness.start({ handshakeTimeoutMs: 300, heartbeatMinMs: 100, deadPeerSlackMs: 100 });
    alice = await TestDevice.register(h, "alice");
  });
  after(() => h.stop());

  it("authenticates over raw TLS with a signed challenge", async () => {
    const connection = await alice.connect();
    assert.equal(alice.authOk!.message.inboxBacklog, 0n);
    connection.close();
    await connection.closed;
  });

  it("authenticates over WebSocket the same way", async () => {
    const connection = await alice.connect({ transport: "websocket" });
    assert.equal(alice.authOk!.type, FrameType.AUTH_OK);
    connection.close();
    await connection.closed;
  });

  it("rejects a signature over the wrong nonce, then closes", async () => {
    const connection = await alice.connect({ authenticate: false });
    const welcome = await connection.request(FrameType.HELLO, { versions: [2] });
    assert.equal(welcome.type, FrameType.WELCOME);
    const reply = await connection.request(FrameType.AUTH, { accountId: alice.accountId, deviceId: 1, signature: alice.signChallenge(randomBytes(32)) });
    assert.equal(reply.type, FrameType.ERROR);
    if (reply.type === FrameType.ERROR) assert.equal(reply.message.code, ProtocolError_Code.AUTH_FAILED);
    const bye = await connection.next(FrameType.BYE);
    assert.equal(bye.message.reason, Bye_Reason.AUTH_FAILED);
    await connection.closed;
  });

  it("rejects a device that doesn't exist", async () => {
    const connection = await alice.connect({ authenticate: false });
    const welcome = await connection.request(FrameType.HELLO, { versions: [2] });
    if (welcome.type !== FrameType.WELCOME) throw new Error("no WELCOME");
    const reply = await connection.request(FrameType.AUTH, { accountId: alice.accountId, deviceId: 9, signature: alice.signChallenge(welcome.message.serverNonce, alice.accountId, 9) });
    assert.equal(reply.type === FrameType.ERROR && reply.message.code, ProtocolError_Code.AUTH_FAILED);
    await connection.closed;
  });

  it("counts only failed sign-ins against an address, since many people can share one", async () => {
    const shared = await Harness.start({ rates: { authPerIp: [0.001, 3] } }, { fresh: false });
    try {
      const signIn = async (signature?: Uint8Array) => {
        const connection = await alice.connect({ authenticate: false, via: shared });
        const welcome = await connection.request(FrameType.HELLO, { versions: [2] });
        assert.equal(welcome.type, FrameType.WELCOME);
        const reply = await connection.request(FrameType.AUTH, {
          accountId: alice.accountId,
          deviceId: alice.deviceId,
          signature: signature ?? alice.signChallenge(welcome.message.serverNonce),
        });
        connection.close();
        return reply.type === FrameType.ERROR ? reply.message.code : reply.type;
      };
      for (let i = 0; i < 10; i++) assert.equal(await signIn(), FrameType.AUTH_OK, `good sign-in ${i + 1}`);
      for (let i = 0; i < 3; i++) assert.equal(await signIn(new Uint8Array(64)), ProtocolError_Code.AUTH_FAILED);
      assert.equal(await signIn(new Uint8Array(64)), ProtocolError_Code.RATE_LIMITED);
    } finally {
      await shared.stop();
    }
  });

  it("refuses requests before authentication", async () => {
    const connection = await alice.connect({ authenticate: false });
    connection.send(FrameType.PROFILES_GET, { usernames: ["alice"] });
    const error = await connection.next(FrameType.ERROR);
    assert.equal(error.message.code, ProtocolError_Code.NOT_AUTHENTICATED);
    await connection.closed;
  });

  it("refuses a client that doesn't speak version 2", async () => {
    const connection = await alice.connect({ authenticate: false });
    connection.send(FrameType.HELLO, { versions: [1] });
    assert.equal((await connection.next(FrameType.ERROR)).message.code, ProtocolError_Code.UNSUPPORTED_VERSION);
    await connection.closed;
  });

  it("closes a connection that never completes the handshake", async () => {
    const connection = await alice.connect({ authenticate: false });
    const bye = await connection.next(FrameType.BYE, 2_000);
    assert.equal(bye.message.reason, Bye_Reason.IDLE_TIMEOUT);
    await connection.closed;
  });

  it("answers PING with PONG carrying the same nonce", async () => {
    const connection = await alice.connect();
    const nonce = randomBytes(8);
    const pong = await connection.request(FrameType.PING, { nonce });
    assert.equal(pong.type, FrameType.PONG);
    if (pong.type === FrameType.PONG) assert.deepEqual(Buffer.from(pong.message.nonce), nonce);
    connection.close();
    await connection.closed;
  });

  it("pings a quiet client, and drops one that never answers", async () => {
    const started = Date.now();
    const connection = await alice.connect({ keepaliveHintMs: 100 });
    await connection.next(FrameType.PING, 1_000);
    await connection.closed; // no PONG: dead after 2 × 100 ms + 100 ms of silence
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 250 && elapsed < 2_000, `closed after ${elapsed} ms`);
  });

  it("keeps a client that answers its pings", async () => {
    const connection = await alice.connect({ keepaliveHintMs: 100 });
    for (let i = 0; i < 5; i++) {
      const ping = await connection.next(FrameType.PING, 1_000);
      connection.send(FrameType.PONG, { nonce: ping.message.nonce }, ping.id);
    }
    assert.equal(connection.isClosed, false);
    connection.close();
    await connection.closed;
  });

  it("replaces an older connection for the same device", async () => {
    const first = await alice.connect();
    const second = await alice.connect();
    assert.equal((await first.next(FrameType.BYE)).message.reason, Bye_Reason.REPLACED);
    await first.closed;
    assert.equal((await second.request(FrameType.PING, { nonce: Uint8Array.of(1) })).type, FrameType.PONG);
    second.close();
    await second.closed;
  });

  it("answers an unknown frame type with UNKNOWN_TYPE and stays open", async () => {
    const connection = await alice.connect();
    connection.raw(encodeFrame(0x6a, 77, Uint8Array.of(1, 2, 3)));
    const error = await connection.next(FrameType.ERROR);
    assert.equal(error.id, 77);
    assert.equal(error.message.code, ProtocolError_Code.UNKNOWN_TYPE);
    assert.equal((await connection.request(FrameType.PING, { nonce: Uint8Array.of(2) })).type, FrameType.PONG);
    connection.close();
    await connection.closed;
  });

  it("closes on a framing error", async () => {
    const connection = await alice.connect();
    connection.raw(encodeFrame(FrameType.PING, 1, new Uint8Array(0), 0x01)); // unknown flag bit
    assert.equal((await connection.next(FrameType.ERROR)).message.code, ProtocolError_Code.BAD_FRAME);
    await connection.closed;
  });
});

describe("graceful shutdown (SPEC.md §8)", { skip: needsDatabase }, () => {
  it("tells every connection to reconnect after a delay spread across the drain window", async () => {
    const h = await Harness.start({ drainWindowMs: 5_000 });
    try {
      const devices = await Promise.all(["drain1", "drain2", "drain3", "drain4"].map((name) => TestDevice.register(h, name)));
      const connections = await Promise.all(devices.map((device) => device.connect()));
      const byes = connections.map((connection) => connection.next(FrameType.BYE));
      await h.stop();
      for (const bye of await Promise.all(byes)) {
        assert.equal(bye.message.reason, Bye_Reason.SERVER_SHUTDOWN);
        assert.ok(bye.message.retryAfterMs < 5_000);
      }
      await Promise.all(connections.map((connection) => connection.closed));
    } finally {
      await h.stop();
    }
  });
});
