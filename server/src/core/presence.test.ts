import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { FrameType } from "@network-chat/protocol";
import { TestDevice } from "../test-support/device.js";
import { Harness, needsDatabase } from "../test-support/harness.js";

let names = 0;

describe("presence, typing, and lookups (SPEC.md §6)", { skip: needsDatabase }, () => {
  let h: Harness;
  before(async () => (h = await Harness.start({ presenceGraceMs: 200 })));
  after(() => h.stop());

  /** Two accounts that share a direct conversation (created by one message). */
  async function contacts() {
    const alice = await TestDevice.register(h, `alice${++names}`);
    const bob = await TestDevice.register(h, `bob${names}`);
    const a = await alice.connect();
    await alice.sendText(alice.conversationWith(bob), [bob], "hi");
    return { alice, bob, a };
  }

  it("announces a contact coming online at once, and going offline after the grace period", async () => {
    const { bob, a } = await contacts();
    assert.equal((await a.request(FrameType.PRESENCE_SUBSCRIBE, { accountIds: [bob.accountId] })).type, FrameType.OK);
    const initial = await a.next(FrameType.PRESENCE);
    assert.equal(initial.message.online, false);
    assert.equal(initial.message.lastSeenMs, 0n, "never seen yet");

    const b = await bob.connect();
    assert.equal((await a.next(FrameType.PRESENCE)).message.online, true);

    const closedAt = Date.now();
    b.close();
    await a.expectNone(FrameType.PRESENCE, 100); // still inside the 200 ms grace period
    const offline = await a.next(FrameType.PRESENCE, 2_000);
    assert.equal(offline.message.online, false);
    assert.ok(offline.message.lastSeenMs >= BigInt(closedAt));
  });

  it("doesn't announce a reconnect that happens within the grace period", async () => {
    const { bob, a } = await contacts();
    let b = await bob.connect();
    await a.request(FrameType.PRESENCE_SUBSCRIBE, { accountIds: [bob.accountId] });
    assert.equal((await a.next(FrameType.PRESENCE)).message.online, true);
    b.close();
    await b.closed;
    b = await bob.connect(); // back within 200 ms
    await a.expectNone(FrameType.PRESENCE, 400);
    b.close();
  });

  it("hides the presence of accounts that share no conversation", async () => {
    const { alice } = await contacts();
    const stranger = await TestDevice.register(h, `stranger${names}`);
    const s = await stranger.connect();
    assert.equal((await s.request(FrameType.PRESENCE_SUBSCRIBE, { accountIds: [alice.accountId] })).type, FrameType.OK);
    await s.expectNone(FrameType.PRESENCE, 200);
  });

  it("forwards typing to the other member's online devices, at most once a second", async () => {
    const { alice, bob, a } = await contacts();
    const b = await bob.connect();
    a.send(FrameType.TYPING, { conversationId: alice.conversationWith(bob), active: true });
    const notice = await b.next(FrameType.TYPING_NOTICE);
    assert.equal(notice.message.accountId, alice.accountId);
    assert.equal(notice.message.active, true);
    a.send(FrameType.TYPING, { conversationId: alice.conversationWith(bob), active: false }); // within the second: dropped
    await b.expectNone(FrameType.TYPING_NOTICE, 300);
    assert.equal(await h.inboxCount(bob), 1, "typing is never queued (the 1 is the 'hi')");
  });

  it("looks up profiles by username or id, and device lists by account", async () => {
    const { alice, bob, a } = await contacts();
    const profiles = await a.request(FrameType.PROFILES_GET, { usernames: [bob.username.toUpperCase(), "nobody-here"], accountIds: [alice.accountId] });
    assert.equal(profiles.type, FrameType.PROFILES);
    if (profiles.type !== FrameType.PROFILES) return;
    assert.deepEqual(
      profiles.message.profiles.map((profile) => [profile.accountId, profile.username]),
      [
        [alice.accountId, alice.username],
        [bob.accountId, bob.username],
      ],
    );
    const devices = await a.request(FrameType.DEVICES_GET, { accountIds: [bob.accountId] });
    assert.equal(devices.type, FrameType.DEVICES);
    if (devices.type !== FrameType.DEVICES) return;
    assert.deepEqual(devices.message.accounts[0].devices.map((device) => [device.deviceId, device.signingKey.length]), [[1, 32]]);
  });
});
