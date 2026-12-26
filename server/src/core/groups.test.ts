import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  ConversationKind,
  devicesHash,
  FrameType,
  Kind,
  ProtocolError_Code,
  ReceiptType,
  Role,
  SystemNotice_Event,
  uuidv7,
  type DecodedFrame,
  type PayloadInit,
} from "@network-chat/protocol";
import { TestDevice, type TestConnection } from "../test-support/device.js";
import { Harness, needsDatabase } from "../test-support/harness.js";

type Deliver = Extract<DecodedFrame, { type: typeof FrameType.DELIVER }>;
type ConversationReply = Extract<DecodedFrame, { type: typeof FrameType.CONVERSATION }>;

const utf8 = new TextEncoder();
let names = 0;

async function create(connection: TestConnection, title: string, members: bigint[]): Promise<ConversationReply> {
  const reply = await connection.request(FrameType.GROUP_CREATE, { title, memberAccountIds: members });
  assert.equal(reply.type, FrameType.CONVERSATION, `GROUP_CREATE failed: ${reply.type === FrameType.ERROR ? reply.message.message : reply.type}`);
  return reply as ConversationReply;
}

const update = (connection: TestConnection, conversationId: Uint8Array, change: PayloadInit<typeof FrameType.GROUP_UPDATE>["change"]) =>
  connection.request(FrameType.GROUP_UPDATE, { conversationId, change });

/**
 * The devices a group message from this connection goes to, as a client finds
 * them: the conversation's members (CONVERSATIONS_GET), then their devices
 * (DEVICES_GET), minus the sending device.
 */
async function groupTargets(connection: TestConnection, conversationId: Uint8Array): Promise<{ accountId: bigint; deviceId: number }[]> {
  const reply = await connection.request(FrameType.CONVERSATIONS_GET, { conversationIds: [conversationId] });
  if (reply.type !== FrameType.CONVERSATIONS || reply.message.conversations.length === 0) return [];
  const members = reply.message.conversations[0].members.map((member) => member.accountId);
  const targets: { accountId: bigint; deviceId: number }[] = [];
  for (let i = 0; i < members.length; i += 64) {
    const devices = await connection.request(FrameType.DEVICES_GET, { accountIds: members.slice(i, i + 64) });
    assert.equal(devices.type, FrameType.DEVICES);
    for (const account of devices.message.accounts) for (const device of account.devices) targets.push({ accountId: account.accountId, deviceId: device.deviceId });
  }
  const self = connection.owner!;
  return targets.filter((device) => !(device.accountId === self.accountId && device.deviceId === self.deviceId));
}

async function sendShared(connection: TestConnection, conversationId: Uint8Array, text: string, msgId = uuidv7()) {
  const hash = devicesHash(await groupTargets(connection, conversationId));
  return connection.request(FrameType.SEND, { msgId, conversationId, kind: Kind.MESSAGE, body: { case: "shared", value: utf8.encode(text) }, devicesHash: hash });
}

const errorCode = (frame: DecodedFrame) => (frame.type === FrameType.ERROR ? frame.message.code : undefined);

/** Next DELIVER whose envelope has the given kind, acknowledging it. */
async function nextOfKind(connection: TestConnection, kind: Kind): Promise<Deliver> {
  const deliver = (await connection.waitFor((frame) => frame.type === FrameType.DELIVER && frame.message.envelope?.kind === kind, `DELIVER of kind ${kind}`)) as Deliver;
  connection.send(FrameType.DELIVER_ACK, { upToSeq: deliver.message.seq });
  return deliver;
}

async function notice(connection: TestConnection) {
  const deliver = await nextOfKind(connection, Kind.SYSTEM);
  const body = deliver.message.envelope!.body;
  assert.equal(body.case, "system");
  return { envelope: deliver.message.envelope!, notice: body.value as Extract<typeof body, { case: "system" }>["value"] };
}

describe("groups (SPEC.md §5.6)", { skip: needsDatabase }, () => {
  let h: Harness;
  before(async () => (h = await Harness.start({ maxGroupMembers: 5, receiptAggregationMs: 150, presenceGraceMs: 100 })));
  after(() => h.stop());

  const fresh = (name: string) => TestDevice.register(h, `${name}${++names}`);

  it("creates a group with its creator as admin, and announces it to every member device", async () => {
    const [alice, bob, carol] = [await fresh("alice"), await fresh("bob"), await fresh("carol")];
    const bob2 = await bob.addDevice();
    const a = await alice.connect();
    const created = await create(a, "Study group", [bob.accountId, carol.accountId]);
    const group = created.message;
    assert.equal(group.kind, ConversationKind.GROUP);
    assert.equal(group.title, "Study group");
    assert.deepEqual(
      group.members.map((m) => [m.accountId, m.role]),
      [
        [alice.accountId, Role.ADMIN],
        [bob.accountId, Role.MEMBER],
        [carol.accountId, Role.MEMBER],
      ],
    );
    for (const device of [bob, bob2, carol]) {
      const { envelope, notice: n } = await notice(await device.connect());
      assert.equal(n.event, SystemNotice_Event.GROUP_CREATED);
      assert.equal(n.actorAccount, alice.accountId);
      assert.deepEqual(n.accounts, [bob.accountId, carol.accountId]);
      assert.equal(n.title, "Study group");
      assert.equal(envelope.convSeq, 1n);
    }
    const own = await notice(a); // the creator's device too: that's how it learns the notice's conv_seq
    assert.equal(own.notice.event, SystemNotice_Event.GROUP_CREATED);
    assert.equal(own.envelope.convSeq, 1n);
  });

  it("fans a shared message out to every member device but the sender's, storing the body once", async () => {
    const [alice, bob, carol] = [await fresh("alice"), await fresh("bob"), await fresh("carol")];
    const alice2 = await alice.addDevice();
    const a = await alice.connect();
    const group = (await create(a, "Fan-out", [bob.accountId, carol.accountId])).message;
    const text = "x".repeat(10_000);
    const ack = await sendShared(a, group.conversationId, text);
    assert.equal(ack.type, FrameType.SEND_ACK);

    const { rows } = await h.query<{ entries: number; header_bytes: number; body_bytes: number }>(
      `SELECT count(*)::int AS entries, sum(octet_length(e.envelope))::int AS header_bytes, max(octet_length(p.body))::int AS body_bytes
       FROM inbox_entries e JOIN message_payloads p ON p.id = e.payload_id
       WHERE p.id = (SELECT max(id) FROM message_payloads)`,
    );
    assert.equal(rows[0].entries, 3, "bob, carol, and alice's other device");
    assert.ok(rows[0].body_bytes > 10_000 && rows[0].body_bytes < 10_010, "the body is stored once");
    assert.ok(rows[0].header_bytes < 3 * 120, `each entry only holds a small header (${rows[0].header_bytes} bytes in all)`);

    for (const device of [bob, carol, alice2]) {
      const deliver = await nextOfKind(await device.connect(), Kind.MESSAGE);
      const body = deliver.message.envelope!.body;
      assert.equal(body.case, "ciphertext");
      assert.equal(new TextDecoder().decode(body.value as Uint8Array), text);
      assert.equal(deliver.message.envelope!.senderAccount, alice.accountId);
    }
    await nextOfKind(a, Kind.SYSTEM); // its own creation notice
    await a.expectNone(FrameType.DELIVER, 200); // but not its own message
  });

  it("refuses shared bodies outside groups, and messages from non-members", async () => {
    const [alice, bob, eve] = [await fresh("alice"), await fresh("bob"), await fresh("eve")];
    const a = await alice.connect();
    const e = await eve.connect();
    assert.equal(errorCode(await sendShared(a, alice.conversationWith(bob), "direct")), ProtocolError_Code.NOT_FOUND);
    await alice.sendText(alice.conversationWith(bob), [bob], "now it exists");
    assert.equal(errorCode(await sendShared(a, alice.conversationWith(bob), "direct")), ProtocolError_Code.BAD_REQUEST);
    const group = (await create(a, "Members only", [bob.accountId])).message;
    assert.equal(errorCode(await sendShared(e, group.conversationId, "let me in")), ProtocolError_Code.FORBIDDEN);
  });

  it("lets only admins change membership, and announces every change, also to those removed", async () => {
    const [alice, bob, carol, dave] = [await fresh("alice"), await fresh("bob"), await fresh("carol"), await fresh("dave")];
    const a = await alice.connect();
    const group = (await create(a, "Club", [bob.accountId, carol.accountId])).message;
    const b = await bob.connect();
    const c = await carol.connect();
    await notice(b);
    await notice(c);

    assert.equal(errorCode(await update(b, group.conversationId, { case: "addMembers", value: { accountIds: [dave.accountId] } })), ProtocolError_Code.FORBIDDEN);

    const added = await update(a, group.conversationId, { case: "addMembers", value: { accountIds: [dave.accountId] } });
    assert.equal(added.type === FrameType.CONVERSATION && added.message.members.length, 4);
    const d = await dave.connect();
    for (const connection of [b, c, d]) {
      const { notice: n } = await notice(connection);
      assert.equal(n.event, SystemNotice_Event.MEMBERS_ADDED);
      assert.deepEqual(n.accounts, [dave.accountId]);
    }
    assert.equal((await sendShared(d, group.conversationId, "hi, I'm new")).type, FrameType.SEND_ACK);
    await nextOfKind(b, Kind.MESSAGE);
    await nextOfKind(c, Kind.MESSAGE); // carol is still a member at this point

    await update(a, group.conversationId, { case: "removeMembers", value: { accountIds: [carol.accountId] } });
    const removal = await notice(c);
    assert.equal(removal.notice.event, SystemNotice_Event.MEMBERS_REMOVED, "carol learns she was removed");
    assert.equal(errorCode(await sendShared(c, group.conversationId, "still here?")), ProtocolError_Code.FORBIDDEN);
    await sendShared(a, group.conversationId, "carol won't see this");
    await nextOfKind(b, Kind.SYSTEM); // bob sees the removal
    await nextOfKind(b, Kind.MESSAGE);
    await c.expectNone(FrameType.DELIVER, 300);
  });

  it("hands admin to the longest-standing member when the last admin leaves", async () => {
    const [alice, bob, carol] = [await fresh("alice"), await fresh("bob"), await fresh("carol")];
    const a = await alice.connect();
    const group = (await create(a, "Hand-over", [bob.accountId, carol.accountId])).message;
    const left = await update(a, group.conversationId, { case: "leave", value: true });
    assert.equal(left.type, FrameType.CONVERSATION);
    const b = await bob.connect();
    await notice(b); // created
    const departure = await notice(b);
    assert.equal(departure.notice.event, SystemNotice_Event.MEMBER_LEFT);
    assert.equal(departure.notice.actorAccount, alice.accountId);
    const promotion = await notice(b);
    assert.equal(promotion.notice.event, SystemNotice_Event.ADMINS_ADDED);
    assert.equal(promotion.notice.actorAccount, 0n, "the server made this change");
    assert.deepEqual(promotion.notice.accounts, [bob.accountId]);

    const listed = await b.request(FrameType.CONVERSATIONS_GET, { conversationIds: [group.conversationId] });
    if (listed.type !== FrameType.CONVERSATIONS) throw new Error("no CONVERSATIONS");
    assert.deepEqual(
      listed.message.conversations[0].members.map((m) => [m.accountId, m.role]),
      [
        [bob.accountId, Role.ADMIN],
        [carol.accountId, Role.MEMBER],
      ],
    );
  });

  it("keeps at least one admin, validates titles, and caps the group's size", async () => {
    const [alice, bob] = [await fresh("alice"), await fresh("bob")];
    const a = await alice.connect();
    const group = (await create(a, "Rules", [bob.accountId])).message;
    assert.equal(errorCode(await update(a, group.conversationId, { case: "makeMembers", value: { accountIds: [alice.accountId] } })), ProtocolError_Code.BAD_REQUEST);
    assert.equal(errorCode(await update(a, group.conversationId, { case: "setTitle", value: "   " })), ProtocolError_Code.BAD_REQUEST);
    const renamed = await update(a, group.conversationId, { case: "setTitle", value: "Better name" });
    assert.equal(renamed.type === FrameType.CONVERSATION && renamed.message.title, "Better name");
    assert.equal(errorCode(await a.request(FrameType.GROUP_CREATE, { title: "Too big", memberAccountIds: [11n, 12n, 13n, 14n, 15n] })), ProtocolError_Code.BAD_REQUEST);
    const many = await h.createAccounts(4, `many${names}-`);
    assert.equal(errorCode(await update(a, group.conversationId, { case: "addMembers", value: { accountIds: many } })), ProtocolError_Code.BAD_REQUEST);
  });

  it("summarises group receipts for the sender, with per-member detail on request", async () => {
    const [alice, bob, carol, dave] = [await fresh("alice"), await fresh("bob"), await fresh("carol"), await fresh("dave")];
    const bob2 = await bob.addDevice();
    const a = await alice.connect();
    const group = (await create(a, "Receipts", [bob.accountId, carol.accountId, dave.accountId])).message;
    const msgId = uuidv7();
    await sendShared(a, group.conversationId, "did everyone get this?", msgId);
    const refs = [{ senderAccount: alice.accountId, msgId }];
    const b2 = await bob2.connect();
    for (const member of [bob, carol, dave]) {
      const connection = await member.connect();
      await connection.request(FrameType.RECEIPT, { conversationId: group.conversationId, type: ReceiptType.DELIVERED, refs });
      await connection.request(FrameType.RECEIPT, { conversationId: group.conversationId, type: ReceiptType.READ, refs });
    }

    // Six receipts in, but alice gets a handful of summaries, not six envelopes.
    let summaries = 0;
    let last = { recipients: 0, delivered: 0, read: 0 };
    while (last.read < 3) {
      const deliver = await nextOfKind(a, Kind.RECEIPT);
      const body = deliver.message.envelope!.body;
      assert.equal(body.case, "receiptSummary");
      if (body.case !== "receiptSummary") return;
      summaries++;
      last = body.value.messages[0];
    }
    assert.ok(summaries <= 3, `${summaries} summaries for 6 receipts`);
    assert.deepEqual(last, { ...last, recipients: 3, delivered: 3, read: 3 });

    const detail = await a.request(FrameType.RECEIPTS_GET, { conversationId: group.conversationId, msgId });
    if (detail.type !== FrameType.RECEIPTS) throw new Error("no RECEIPTS");
    assert.equal(detail.message.recipients, 3);
    assert.deepEqual(new Set(detail.message.members.map((m) => m.accountId)), new Set([bob.accountId, carol.accountId, dave.accountId]));
    assert.ok(detail.message.members.every((m) => m.readMs > 0n));
    const b1 = bob.connection!;
    assert.equal(errorCode(await b1.request(FrameType.RECEIPTS_GET, { conversationId: group.conversationId, msgId })), ProtocolError_Code.NOT_FOUND, "only the sender may ask");

    // READ still goes, individually, to the reader's own other devices.
    const read = await b2.waitFor((frame) => frame.type === FrameType.DELIVER && frame.message.envelope?.body.case === "receipt", "bob's READ on his other device");
    assert.equal(read.type === FrameType.DELIVER && read.message.envelope!.body.case === "receipt" && read.message.envelope!.body.value.type, ReceiptType.READ);
  });

  it("deletes a shared payload once every device has acknowledged it", async () => {
    const [alice, bob] = [await fresh("alice"), await fresh("bob")];
    const { rows: before } = await h.query<{ id: string | null }>("SELECT max(id)::text AS id FROM message_payloads");
    const a = await alice.connect();
    const group = (await create(a, "Cleanup", [bob.accountId])).message;
    await sendShared(a, group.conversationId, "read me, then forget me");
    const remaining = async () =>
      (await h.query<{ n: number }>("SELECT count(*)::int AS n FROM message_payloads WHERE id > $1", [before[0].id ?? "0"])).rows[0].n;
    assert.equal(await remaining(), 2, "the creation notice and the message");

    const b = await bob.connect();
    await notice(a); // alice's own copy of the creation notice, acknowledged
    await notice(b); // acknowledged
    await nextOfKind(b, Kind.MESSAGE); // acknowledged
    await new Promise((resolve) => setTimeout(resolve, 200)); // let the acks land
    await h.query("UPDATE message_payloads SET created_at = NOW() - INTERVAL '2 minutes' WHERE id > $1", [before[0].id ?? "0"]);
    await h.server.maintain();
    assert.equal(await remaining(), 0);
  });

  it("lists only the requester's conversations", async () => {
    const [alice, bob, eve] = [await fresh("alice"), await fresh("bob"), await fresh("eve")];
    const a = await alice.connect();
    await alice.sendText(alice.conversationWith(bob), [bob], "direct");
    const group = (await create(a, "Private", [bob.accountId])).message;
    const mine = await a.request(FrameType.CONVERSATIONS_GET, { conversationIds: [] });
    if (mine.type !== FrameType.CONVERSATIONS) throw new Error("no CONVERSATIONS");
    assert.deepEqual(
      mine.message.conversations.map((c) => c.kind),
      [ConversationKind.DIRECT, ConversationKind.GROUP],
    );
    const e = await eve.connect();
    const theirs = await e.request(FrameType.CONVERSATIONS_GET, { conversationIds: [group.conversationId] });
    assert.equal(theirs.type === FrameType.CONVERSATIONS && theirs.message.conversations.length, 0);
  });

  it("stops showing presence to a member once they're removed", async () => {
    const [alice, bob, eve] = [await fresh("alice"), await fresh("bob"), await fresh("eve")];
    const a = await alice.connect();
    const group = (await create(a, "Presence", [bob.accountId, eve.accountId])).message;
    const e = await eve.connect();
    await e.request(FrameType.PRESENCE_SUBSCRIBE, { accountIds: [alice.accountId] });
    assert.equal((await e.next(FrameType.PRESENCE)).message.online, true);

    await update(a, group.conversationId, { case: "removeMembers", value: { accountIds: [eve.accountId] } });
    a.close();
    await a.closed;
    await e.expectNone(FrameType.PRESENCE, 400); // past the 100 ms grace period: eve no longer hears
  });
});

describe("a 500-member group", { skip: needsDatabase }, () => {
  it("fans one message out to 499 devices in one transaction, with one copy of the body", async () => {
    const h = await Harness.start({ maxGroupMembers: 1_024 });
    try {
      const alice = await TestDevice.register(h, "bigalice");
      const others = await h.createAccounts(499, "member");
      const a = await alice.connect();
      let started = Date.now();
      const group = (await create(a, "Everyone", others)).message;
      const createMs = Date.now() - started;
      const hash = devicesHash(await groupTargets(a, group.conversationId)); // the client's lookups, not timed
      started = Date.now();
      const ack = await a.request(FrameType.SEND, {
        msgId: uuidv7(),
        conversationId: group.conversationId,
        kind: Kind.MESSAGE,
        body: { case: "shared", value: utf8.encode("y".repeat(10_000)) },
        devicesHash: hash,
      });
      const sendMs = Date.now() - started;
      assert.equal(ack.type, FrameType.SEND_ACK);

      const { rows } = await h.query<{ entries: number; header_bytes: number }>(
        `SELECT count(*)::int AS entries, sum(octet_length(envelope))::int AS header_bytes
         FROM inbox_entries WHERE payload_id = (SELECT max(id) FROM message_payloads)`,
      );
      assert.equal(rows[0].entries, 499);
      const copies = 499 * 10_000;
      console.log(
        `# 500-member group: create ${createMs} ms, send ${sendMs} ms; ` +
          `stored ${rows[0].header_bytes + 10_000} bytes instead of ${copies} (${Math.round(copies / (rows[0].header_bytes + 10_000))}× less)`,
      );
      assert.ok(rows[0].header_bytes < 499 * 120);
    } finally {
      await h.stop();
    }
  });
});
