import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  Bye_Reason,
  deviceListTranscript,
  DeviceListSchema,
  devicesHash,
  FrameType,
  Kind,
  ProtocolError_Code,
  signedPrekeyTranscript,
  uuidv7,
  type DecodedFrame,
} from "@network-chat/protocol";
import { TestDevice, type TestConnection } from "../test-support/device.js";
import { Harness, needsDatabase } from "../test-support/harness.js";

const errorCode = (frame: DecodedFrame) => (frame.type === FrameType.ERROR ? frame.message.code : undefined);
const errorText = (frame: DecodedFrame) => (frame.type === FrameType.ERROR ? frame.message.message : "");
let names = 0;

/** A device list signed by `signer` (normally the account's device 1). */
function signedList(signer: TestDevice, version: number, devices: { deviceId: number; signingKey: Uint8Array }[], accountId = signer.accountId) {
  const list = toBinary(DeviceListSchema, create(DeviceListSchema, { accountId, version, devices, issuedMs: BigInt(Date.now()) }));
  return { list, signature: signer.signBytes(deviceListTranscript(list)) };
}

describe("prekeys, device lists, and linking (SPEC.md §5.7, §5.8)", { skip: needsDatabase }, () => {
  let h: Harness;
  before(async () => (h = await Harness.start({ maxPrekeysPerUpload: 10, maxStoredPrekeys: 12 })));
  after(() => h.stop());

  const fresh = (name: string, oneTime = 3) => TestDevice.register(h, `${name}${++names}`, oneTime);

  async function linkCode(connection: TestConnection): Promise<string> {
    const reply = await connection.request(FrameType.LINK_CREATE, {});
    assert.equal(reply.type, FrameType.LINK_CODE, errorText(reply));
    return reply.message.code;
  }

  async function redeem(code: string, device: ReturnType<typeof TestDevice.unlinked>, name = "new phone") {
    return fetch(`${h.baseUrl}/v2/devices/link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, signing_key: Buffer.from(device.publicKey).toString("base64url"), name, prekeys: TestDevice.prekeysJson(device.sign, 2) }),
    });
  }

  const poll = (requestId: string) => fetch(`${h.baseUrl}/v2/devices/link/${requestId}`);

  it("hands out each one-time prekey once, then bundles without one", async () => {
    const [alice, bob] = [await fresh("alice"), await fresh("bob", 2)];
    const a = await alice.connect();
    assert.equal((await bob.connect()).isClosed, false);
    assert.equal(bob.authOk!.message.oneTimePrekeys, 2, "AUTH_OK reports what's left");

    const taken: number[] = [];
    for (let i = 0; i < 3; i++) {
      const reply = await a.request(FrameType.KEYS_GET, { devices: [{ accountId: bob.accountId, deviceId: 1 }] });
      assert.equal(reply.type, FrameType.KEY_BUNDLES, errorText(reply));
      const [bundle] = reply.message.bundles;
      assert.equal(bundle.signedPrekey?.keyId, 1);
      assert.deepEqual(Buffer.from(bundle.identityKey), Buffer.from((await h.query("SELECT signing_key FROM devices WHERE account_id = $1", [bob.accountId.toString()])).rows[0].signing_key));
      if (bundle.oneTimePrekey) taken.push(bundle.oneTimePrekey.keyId);
    }
    assert.deepEqual(taken, [1, 2], "two one-time prekeys, each once; the third bundle has none");
    const status = await bob.connection!.request(FrameType.KEYS_UPLOAD, { oneTimePrekeys: [] });
    assert.equal(status.type, FrameType.KEYS_STATUS);
    assert.equal(status.message.oneTimePrekeys, 0);
  });

  it("checks uploads: the signed prekey's signature, sizes, and how many are kept", async () => {
    const alice = await fresh("alice", 0);
    const a = await alice.connect();
    const publicKey = randomBytes(32);
    const forged = { keyId: 2, publicKey, signature: (await fresh("mallory", 0)).signBytes(signedPrekeyTranscript(2, publicKey)) };
    assert.equal(errorCode(await a.request(FrameType.KEYS_UPLOAD, { signedPrekey: forged, oneTimePrekeys: [] })), ProtocolError_Code.BAD_REQUEST);

    const genuine = { keyId: 2, publicKey, signature: alice.signBytes(signedPrekeyTranscript(2, publicKey)) };
    const keys = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ keyId: from + i, publicKey: randomBytes(32) }));
    assert.equal(errorCode(await a.request(FrameType.KEYS_UPLOAD, { signedPrekey: genuine, oneTimePrekeys: keys(1, 11) })), ProtocolError_Code.BAD_REQUEST, "over the per-upload limit");
    const ok = await a.request(FrameType.KEYS_UPLOAD, { signedPrekey: genuine, oneTimePrekeys: keys(1, 10) });
    assert.equal(ok.type, FrameType.KEYS_STATUS, errorText(ok));
    assert.deepEqual([ok.message.oneTimePrekeys, ok.message.signedPrekeyId], [10, 2]);
    assert.equal(errorCode(await a.request(FrameType.KEYS_UPLOAD, { oneTimePrekeys: keys(11, 3) })), ProtocolError_Code.BAD_REQUEST, "13 stored is over 12");
    const after = await a.request(FrameType.KEYS_UPLOAD, { oneTimePrekeys: [] });
    assert.equal(after.type === FrameType.KEYS_STATUS && after.message.oneTimePrekeys, 10, "the refused upload changed nothing");
  });

  it("accepts a device list only from device 1, signed by it, with a higher version and device 1's own key", async () => {
    const alice = await fresh("alice");
    const alice2 = await alice.addDevice();
    const a = await alice.connect();
    const a2 = await alice2.connect();
    const key1 = (await h.query("SELECT signing_key FROM devices WHERE account_id = $1 AND device_id = 1", [alice.accountId.toString()])).rows[0].signing_key;
    const key2 = (await h.query("SELECT signing_key FROM devices WHERE account_id = $1 AND device_id = 2", [alice.accountId.toString()])).rows[0].signing_key;
    const both = [
      { deviceId: 1, signingKey: key1 },
      { deviceId: 2, signingKey: key2 },
    ];
    const publish = (connection: TestConnection, signed: ReturnType<typeof signedList>) => connection.request(FrameType.DEVICE_LIST_PUBLISH, { signed });

    assert.equal(errorCode(await publish(a2, signedList(alice2, 1, both))), ProtocolError_Code.FORBIDDEN, "not from device 2");
    assert.equal(errorCode(await publish(a, signedList(alice2, 1, both))), ProtocolError_Code.BAD_REQUEST, "signed by the wrong key");
    assert.equal(errorCode(await publish(a, signedList(alice, 1, both, alice.accountId + 1n))), ProtocolError_Code.BAD_REQUEST, "for another account");
    assert.equal(errorCode(await publish(a, signedList(alice, 1, [{ deviceId: 1, signingKey: randomBytes(32) }, both[1]]))), ProtocolError_Code.BAD_REQUEST, "device 1's key changed");
    assert.equal(errorCode(await publish(a, signedList(alice, 1, [...both, { deviceId: 3, signingKey: randomBytes(32) }]))), ProtocolError_Code.BAD_REQUEST, "a device nobody linked");

    assert.equal((await publish(a, signedList(alice, 1, both))).type, FrameType.OK);
    assert.equal(errorCode(await publish(a, signedList(alice, 1, both))), ProtocolError_Code.BAD_REQUEST, "same version again");

    const bob = await fresh("bob");
    const devices = await (await bob.connect()).request(FrameType.DEVICES_GET, { accountIds: [alice.accountId] });
    assert.equal(devices.type, FrameType.DEVICES);
    const signed = devices.message.accounts[0].signedList!;
    assert.equal(fromBinary(DeviceListSchema, signed.list).version, 1, "DEVICES carries the signed list");
  });

  it("links a device: code, request to the primary, approval by signed list, then the new device connects", async () => {
    const alice = await fresh("alice");
    const a = await alice.connect();
    const code = await linkCode(a);
    assert.match(code, /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);

    const phone = TestDevice.unlinked(h);
    const started = await redeem(code.toLowerCase().replace("-", " "), phone); // typed sloppily: still the same code
    assert.equal(started.status, 202);
    const { request_id } = (await started.json()) as { request_id: string };
    assert.equal((await redeem(code, TestDevice.unlinked(h))).status, 404, "a code works once");
    assert.equal((await poll(request_id)).status, 202, "pending until the primary approves");

    // The primary receives the request in its inbox.
    const deliver = (await a.waitFor((f) => f.type === FrameType.DELIVER && f.message.envelope?.kind === Kind.SYSTEM, "link request")) as Extract<DecodedFrame, { type: typeof FrameType.DELIVER }>;
    a.send(FrameType.DELIVER_ACK, { upToSeq: deliver.message.seq });
    const body = deliver.message.envelope!.body;
    assert.equal(body.case, "linkRequest");
    const request = body.value as Extract<typeof body, { case: "linkRequest" }>["value"];
    assert.equal(request.requestId, request_id);
    assert.deepEqual(Buffer.from(request.signingKey), Buffer.from(phone.publicKey));
    assert.equal(request.name, "new phone");

    // A list that gives the new device another key is refused; the right one is accepted.
    const key1 = (await h.query("SELECT signing_key FROM devices WHERE account_id = $1 AND device_id = 1", [alice.accountId.toString()])).rows[0].signing_key;
    const wrong = signedList(alice, 1, [{ deviceId: 1, signingKey: key1 }, { deviceId: request.deviceId, signingKey: randomBytes(32) }]);
    assert.equal(errorCode(await a.request(FrameType.DEVICE_LIST_PUBLISH, { signed: wrong, approveRequestId: request_id })), ProtocolError_Code.BAD_REQUEST);
    const right = signedList(alice, 1, [{ deviceId: 1, signingKey: key1 }, { deviceId: request.deviceId, signingKey: phone.publicKey }]);
    const approved = await a.request(FrameType.DEVICE_LIST_PUBLISH, { signed: right, approveRequestId: request_id });
    assert.equal(approved.type, FrameType.OK, errorText(approved));

    const done = await poll(request_id);
    assert.equal(done.status, 200);
    const linked = (await done.json()) as { account_id: string; device_id: number; username: string };
    assert.deepEqual(linked, { account_id: alice.accountId.toString(), device_id: request.deviceId, username: alice.username });

    const newDevice = phone.become(alice.accountId, linked.device_id, alice.username);
    await newDevice.connect();
    assert.equal(newDevice.authOk!.message.oneTimePrekeys, 2, "the prekeys sent with the link request were installed");
    assert.equal(newDevice.authOk!.message.deviceListVersion, 1);
  });

  it("revokes a device left off a new list: it's disconnected, can't sign in, and gets nothing more", async () => {
    const alice = await fresh("alice");
    const alice2 = await alice.addDevice();
    const a = await alice.connect();
    const a2 = await alice2.connect();
    const key1 = (await h.query("SELECT signing_key FROM devices WHERE account_id = $1 AND device_id = 1", [alice.accountId.toString()])).rows[0].signing_key;
    assert.equal((await a.request(FrameType.DEVICE_LIST_PUBLISH, { signed: signedList(alice, 1, [{ deviceId: 1, signingKey: key1 }]) })).type, FrameType.OK);

    const bye = await a2.next(FrameType.BYE);
    assert.equal(bye.message.reason, Bye_Reason.DEVICE_REVOKED);
    await assert.rejects(alice2.connect(), /AUTH_OK/);

    const bob = await fresh("bob");
    const b = await bob.connect();
    const devices = await b.request(FrameType.DEVICES_GET, { accountIds: [alice.accountId] });
    assert.deepEqual(devices.type === FrameType.DEVICES && devices.message.accounts[0].devices.map((d) => d.deviceId), [1]);
    const sent = await bob.sendText(bob.conversationWith(alice), [{ accountId: alice.accountId, deviceId: 2 }], "to the old laptop");
    assert.equal(errorCode(sent), ProtocolError_Code.MISMATCHED_DEVICES);
    assert.equal(await h.inboxCount(alice2), 0);
  });

  it("checks a group send's devices_hash, and gives each key distribution only to its device", async () => {
    const [alice, bob, carol] = [await fresh("alice"), await fresh("bob"), await fresh("carol")];
    const a = await alice.connect();
    const [b, c] = [await bob.connect(), await carol.connect()];
    const created = await a.request(FrameType.GROUP_CREATE, { title: "Keys", memberAccountIds: [bob.accountId, carol.accountId] });
    assert.equal(created.type, FrameType.CONVERSATION);
    const conversationId = created.message.conversationId;
    const targets = [
      { accountId: bob.accountId, deviceId: 1 },
      { accountId: carol.accountId, deviceId: 1 },
    ];
    const send = (hash: Uint8Array, keyDistribution: { accountId: bigint; deviceId: number; ciphertext: Uint8Array }[] = []) =>
      a.request(FrameType.SEND, { msgId: uuidv7(), conversationId, kind: Kind.MESSAGE, body: { case: "shared", value: Uint8Array.of(1, 2, 3) }, devicesHash: hash, keyDistribution });

    assert.equal(errorCode(await send(devicesHash(targets.slice(0, 1)))), ProtocolError_Code.MISMATCHED_DEVICES, "carol's device left out");
    await bob.addDevice();
    assert.equal(errorCode(await send(devicesHash(targets))), ProtocolError_Code.MISMATCHED_DEVICES, "bob has a new device the sender doesn't know");
    const all = [...targets, { accountId: bob.accountId, deviceId: 2 }];
    assert.equal(errorCode(await send(devicesHash(all), [{ accountId: alice.accountId, deviceId: 7, ciphertext: Uint8Array.of(9) }])), ProtocolError_Code.BAD_REQUEST, "a key for a stranger");

    const ack = await send(devicesHash(all), [{ accountId: bob.accountId, deviceId: 1, ciphertext: Uint8Array.of(0xb0, 0xb0) }]);
    assert.equal(ack.type, FrameType.SEND_ACK, errorText(ack));
    const message = (connection: TestConnection) =>
      connection.waitFor((f) => f.type === FrameType.DELIVER && f.message.envelope?.kind === Kind.MESSAGE, "group message") as Promise<Extract<DecodedFrame, { type: typeof FrameType.DELIVER }>>;
    const [toBob, toCarol] = [await message(b), await message(c)];
    assert.deepEqual([...toBob.message.envelope!.keyDistribution], [0xb0, 0xb0]);
    assert.equal(toCarol.message.envelope!.keyDistribution.length, 0);
    for (const deliver of [toBob, toCarol]) {
      const body = deliver.message.envelope!.body;
      assert.deepEqual(body.case === "ciphertext" && [...body.value], [1, 2, 3], "everyone gets the one shared ciphertext");
    }
  });
});
