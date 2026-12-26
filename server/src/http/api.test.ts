import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { TestDevice } from "../test-support/device.js";
import { Harness, needsDatabase } from "../test-support/harness.js";

describe("HTTPS bootstrap API", { skip: needsDatabase }, () => {
  let h: Harness;
  before(async () => (h = await Harness.start()));
  after(() => h.stop());

  const post = (path: string, body: unknown, contentType = "application/json") =>
    fetch(`${h.baseUrl}${path}`, { method: "POST", headers: { "Content-Type": contentType }, body: JSON.stringify(body) });

  const startRegistration = async (username: string) => {
    const { publicKey } = TestDevice.keyPair();
    const response = await post("/v2/accounts", { username, email: `${username}@example.test`, device: { signing_key: Buffer.from(publicKey).toString("base64url") } });
    assert.equal(response.status, 202);
    return ((await response.json()) as { pending_id: string }).pending_id;
  };

  it("registers an account and its first device once the emailed code is confirmed", async () => {
    const alice = await TestDevice.register(h, "alice");
    assert.equal(alice.deviceId, 1);
    const { rows } = await h.query("SELECT name, octet_length(signing_key) AS key_bytes FROM devices WHERE account_id = $1", [alice.accountId.toString()]);
    assert.deepEqual(rows, [{ name: "alice's laptop", key_bytes: 32 }]);
  });

  it("refuses a username that differs only in case", async () => {
    const { publicKey } = TestDevice.keyPair();
    const response = await post("/v2/accounts", { username: "ALICE", email: "other@example.test", device: { signing_key: Buffer.from(publicKey).toString("base64url") } });
    assert.equal(response.status, 409);
    assert.equal(((await response.json()) as { error: { code: string } }).error.code, "USERNAME_TAKEN");
  });

  it("tells someone who signs up again with the same details that the account exists, so they can recover it", async () => {
    const { publicKey } = TestDevice.keyPair();
    const response = await post("/v2/accounts", { username: "alice", email: "alice@example.test", device: { signing_key: Buffer.from(publicKey).toString("base64url") } });
    assert.equal(response.status, 409);
    assert.equal(((await response.json()) as { error: { code: string } }).error.code, "EMAIL_TAKEN");
  });

  it("refuses wrong codes, then gives up after five attempts", async () => {
    const pendingId = await startRegistration("mallory");
    const right = h.mailbox.codes.get("mallory@example.test")!;
    const wrong = right === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) assert.equal((await post("/v2/accounts/verify", { pending_id: pendingId, code: wrong })).status, 400);
    const blocked = await post("/v2/accounts/verify", { pending_id: pendingId, code: right });
    assert.equal(blocked.status, 429);
    const gone = await post("/v2/accounts/verify", { pending_id: pendingId, code: right });
    assert.equal(gone.status, 404, "the registration is discarded, so even the right code no longer works");
  });

  it("says so when a code can't be emailed, and leaves nothing waiting for it", async () => {
    const waiting = async (table: string) => Number((await h.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
    const before = { registrations: await waiting("account_registrations"), recoveries: await waiting("account_recoveries") };
    const device = { signing_key: Buffer.from(TestDevice.keyPair().publicKey).toString("base64url") };
    h.mailbox.down = true;
    try {
      const requests = [
        ["/v2/accounts", { username: "olivia", email: "olivia@example.test", device }],
        // More often than an account may ask in a day: codes that never left don't count.
        ...Array.from({ length: 7 }, () => ["/v2/accounts/recover", { email: "alice@example.test", device }]),
      ] as [string, unknown][];
      for (const [path, body] of requests) {
        const response = await post(path, body);
        assert.equal(response.status, 503);
        assert.equal(((await response.json()) as { error: { code: string } }).error.code, "EMAIL_FAILED");
      }
    } finally {
      h.mailbox.down = false;
    }
    assert.deepEqual({ registrations: await waiting("account_registrations"), recoveries: await waiting("account_recoveries") }, before);
    assert.ok(h.logs.some((line) => line.includes("[email] not sent: the provider is down")));
    assert.equal((await post("/v2/accounts/recover", { email: "alice@example.test", device })).status, 202);
  });

  it("rejects a signing key that isn't a 32-byte Ed25519 key", async () => {
    const response = await post("/v2/accounts", { username: "trent", email: "trent@example.test", device: { signing_key: "AAAA" } });
    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as { error: { code: string } }).error.code, "BAD_KEY");
  });

  it("rejects bodies that aren't JSON", async () => {
    assert.equal((await post("/v2/accounts", "username=x", "application/x-www-form-urlencoded")).status, 415);
  });

  it("answers health checks and 404s everything else", async () => {
    const health = await fetch(`${h.baseUrl}/v2/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, draining: false, server: "test", instance: h.server.instanceId, connections: 0 });
    assert.equal((await fetch(`${h.baseUrl}/v2/anything`)).status, 404);
  });
});
