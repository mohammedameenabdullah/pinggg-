/**
 * Recovering an account whose devices are lost (SPEC.md §5.10): what the new
 * device gets, what the old ones lose, and what an attacker can't do.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { create, toBinary } from "@bufbuild/protobuf";
import { Bye_Reason, deviceListTranscript, DeviceListSchema, FrameType, ProtocolError_Code, Role, type DecodedFrame } from "@network-chat/protocol";
import { TestDevice } from "../test-support/device.js";
import { Harness, needsDatabase } from "../test-support/harness.js";

const errorCode = (frame: DecodedFrame) => (frame.type === FrameType.ERROR ? frame.message.code : `frame ${frame.type}`);

describe("account recovery (SPEC.md §5.10)", { skip: needsDatabase }, () => {
  let h: Harness;
  let names = 0;
  before(async () => (h = await Harness.start()));
  after(() => h.stop());

  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${h.baseUrl}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, headers: response.headers, body: (await response.json()) as Record<string, any> };
  };
  const register = (name: string, prekeys = 0) => TestDevice.register(h, `${name}${++names}`, prekeys);
  const emailOf = (device: TestDevice) => `${device.username.toLowerCase()}@example.test`;

  /** Asks for a recovery code, as a new device would. */
  async function begin(email: string) {
    const device = TestDevice.unlinked(h);
    const response = await post("/v2/accounts/recover", { email, device: { signing_key: Buffer.from(device.publicKey).toString("base64url"), name: "new phone" } });
    return { device, response, pendingId: response.body.pending_id as string, code: h.mailbox.codes.get(email)! };
  }

  async function recover(lost: TestDevice): Promise<TestDevice> {
    const { device, pendingId, code } = await begin(emailOf(lost));
    const done = await post("/v2/accounts/recover/verify", { pending_id: pendingId, code, prekeys: TestDevice.prekeysJson(device.sign, 3) });
    assert.equal(done.status, 201, JSON.stringify(done.body));
    assert.equal(done.body.username, lost.username);
    assert.equal(done.body.account_id, lost.accountId.toString(), "the same account");
    return device.become(lost.accountId, done.body.device_id, lost.username);
  }

  const wrongCode = (code: string) => (code === "000000" ? "111111" : "000000");

  it("moves the account to a new device: the next id, and every old device signed out", async () => {
    const bob = await register("bob", 2);
    const laptop = await bob.addDevice();
    const [b, l] = [await bob.connect(), await laptop.connect()];
    const recovered = await recover(bob);
    assert.equal(recovered.deviceId, 3, "ids are never reused: 1 and 2 were taken");
    for (const connection of [b, l]) assert.equal((await connection.next(FrameType.BYE)).message.reason, Bye_Reason.DEVICE_REVOKED);
    await assert.rejects(bob.connect(), /expected AUTH_OK/, "the old key no longer signs in");
    const r = await recovered.connect();
    assert.equal(recovered.authOk!.message.oneTimePrekeys, 3, "its prekeys are there, so people can write to it at once");
    const listed = await r.request(FrameType.DEVICES_GET, { accountIds: [bob.accountId] });
    assert.ok(listed.type === FrameType.DEVICES);
    assert.deepEqual(listed.message.accounts[0].devices.map((device) => device.deviceId), [3]);
  });

  it("keeps the account's place in its groups, and lists them for the new device", async () => {
    const [alice, bob] = [await register("alice"), await register("bob")];
    const b = await bob.connect();
    const created = await b.request(FrameType.GROUP_CREATE, { title: "Networks", memberAccountIds: [alice.accountId] });
    assert.equal(created.type, FrameType.CONVERSATION);
    const r = await (await recover(bob)).connect();
    const list = await r.request(FrameType.CONVERSATIONS_GET, { conversationIds: [] });
    assert.ok(list.type === FrameType.CONVERSATIONS);
    const [group] = list.message.conversations;
    assert.equal(group.title, "Networks");
    assert.equal(group.members.find((member) => member.accountId === bob.accountId)!.role, Role.ADMIN, "still its admin");
  });

  it("refuses messages encrypted for the lost device, so nobody writes to a key that's gone", async () => {
    const [alice, bob] = [await register("alice"), await register("bob")];
    await alice.connect();
    const conversation = alice.conversationWith(bob);
    assert.equal((await alice.sendText(conversation, [bob], "before")).type, FrameType.SEND_ACK);
    assert.equal(await h.inboxCount(bob), 1);
    const recovered = await recover(bob);
    assert.equal(await h.inboxCount(bob), 0, "what waited for the lost device could never be read: deleted");
    assert.equal(errorCode(await alice.sendText(conversation, [bob], "to the old key")), ProtocolError_Code.MISMATCHED_DEVICES);
    assert.equal((await alice.sendText(conversation, [recovered], "to the new key")).type, FrameType.SEND_ACK);
  });

  it("makes the new device the primary: it links devices and signs the list, starting over", async () => {
    const bob = await register("bob");
    const b = await bob.connect();
    const oldCode = await b.request(FrameType.LINK_CREATE, {});
    assert.ok(oldCode.type === FrameType.LINK_CODE);
    const recovered = await recover(bob);
    const r = await recovered.connect();
    const phone = TestDevice.unlinked(h);
    const link = (code: string) => post("/v2/devices/link", { code, signing_key: Buffer.from(phone.publicKey).toString("base64url"), name: "phone" });
    assert.equal((await link(oldCode.message.code)).status, 404, "the old primary's link code died with it");

    const newCode = await r.request(FrameType.LINK_CREATE, {});
    assert.ok(newCode.type === FrameType.LINK_CODE);
    assert.equal((await link(newCode.message.code)).status, 202);
    const deliver = await r.next(FrameType.DELIVER);
    const request = deliver.message.envelope!.body;
    assert.ok(request.case === "linkRequest", "the request reaches the new primary, not device 1");
    const key = (await h.query("SELECT signing_key FROM devices WHERE account_id = $1 AND device_id = $2", [bob.accountId.toString(), recovered.deviceId])).rows[0].signing_key;
    const list = toBinary(DeviceListSchema, create(DeviceListSchema, {
      accountId: bob.accountId,
      version: 1,
      devices: [{ deviceId: recovered.deviceId, signingKey: key }, { deviceId: request.value.deviceId, signingKey: phone.publicKey }],
    }));
    const signed = { list, signature: recovered.signBytes(deviceListTranscript(list)) };
    assert.equal((await r.request(FrameType.DEVICE_LIST_PUBLISH, { signed, approveRequestId: request.value.requestId })).type, FrameType.OK);

    const p = await phone.become(bob.accountId, request.value.deviceId, bob.username).connect();
    assert.equal(errorCode(await p.request(FrameType.LINK_CREATE, {})), ProtocolError_Code.FORBIDDEN, "a linked device isn't the primary");
  });

  it("gives five guesses per code, even when they're sent all at once", async () => {
    const bob = await register("bob");
    const { pendingId, code } = await begin(emailOf(bob));
    const guesses = await Promise.all(Array.from({ length: 20 }, () => post("/v2/accounts/recover/verify", { pending_id: pendingId, code: wrongCode(code) })));
    assert.equal(guesses.filter((guess) => guess.body.error.code === "WRONG_CODE").length, 5);
    assert.equal(guesses.filter((guess) => guess.body.error.code === "TOO_MANY_ATTEMPTS").length, 15);
    assert.equal((await post("/v2/accounts/recover/verify", { pending_id: pendingId, code })).status, 429, "then not even the right code works");
    await bob.connect(); // and the account's own device is untouched
  });

  it("sends an account at most five codes a day, counting parallel requests", async () => {
    const bob = await register("bob");
    const started = await Promise.all(Array.from({ length: 8 }, () => begin(emailOf(bob))));
    assert.equal(started.filter(({ response }) => response.status === 202).length, 5);
    const refused = started.find(({ response }) => response.status === 429)!.response;
    assert.equal(refused.body.error.code, "TOO_MANY_RECOVERIES");
    assert.ok(Number(refused.headers.get("retry-after")) > 86_000, "try again in a day");
    await h.query("UPDATE account_recoveries SET created_at = created_at - INTERVAL '25 hours' WHERE account_id = $1", [bob.accountId.toString()]);
    assert.equal((await begin(emailOf(bob))).response.status, 202, "a day later it works again");
  });

  it("uses a code once, and a finished recovery cancels the others", async () => {
    const bob = await register("bob");
    const first = await begin(emailOf(bob));
    const other = await begin(emailOf(bob));
    const finish = { pending_id: other.pendingId, code: other.code };
    const results = await Promise.all([post("/v2/accounts/recover/verify", finish), post("/v2/accounts/recover/verify", finish)]);
    assert.deepEqual(results.map((result) => result.status).sort(), [201, 404], "two at once: one wins");
    assert.equal((await post("/v2/accounts/recover/verify", { pending_id: first.pendingId, code: first.code })).status, 404, "the earlier one is cancelled");
  });

  it("refuses expired codes, unknown addresses, and bad keys", async () => {
    const bob = await register("bob");
    const { pendingId, code } = await begin(emailOf(bob));
    await h.query("UPDATE account_recoveries SET expires_at = NOW() - INTERVAL '1 second' WHERE id = $1", [pendingId]);
    assert.equal((await post("/v2/accounts/recover/verify", { pending_id: pendingId, code })).status, 410);
    const nobody = (await begin("nobody@example.test")).response;
    assert.deepEqual([nobody.status, nobody.body.error.code], [404, "NO_ACCOUNT"]);
    assert.equal((await post("/v2/accounts/recover", { email: emailOf(bob), device: { signing_key: "AAAA" } })).body.error.code, "BAD_KEY");
  });
});
