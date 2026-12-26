/**
 * End-to-end tests: real NcpClients against a real relay and PostgreSQL
 * (TEST_DATABASE_URL), with faults injected between them. They check the
 * guarantees of SPEC.md §12: delivery to offline devices, no duplicates on
 * retry, no loss across disconnects, isolation from stalled devices, and
 * "delivered" only once the recipient device has the message. The last tests
 * attack the end-to-end encryption: they play a server that reads its
 * database, adds devices, swaps keys, and replays messages.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { decodeFrame, EnvelopeSchema, FrameDecoder, FrameType, uuidv7, type Frame } from "@network-chat/protocol";
import { Harness, needsDatabase } from "@network-chat/server/test-support";
import { NcpClient } from "./client.js";
import { generateDeviceKeys, parseIdentity, serializeIdentity, type Identity } from "./identity.js";
import { FileStore } from "./node/fileStore.js";
import { tlsTransport } from "./node/tls.js";
import { completeRecovery, completeRegistration, fetchGetter, fetchPoster, finishLink, startLink, startRecovery, startRegistration } from "./register.js";
import { MemoryStore, type ClientStore, type StoredMessage } from "./store.js";
import { webSocketTransport, type FrameConnection, type Transport } from "./transport.js";

const FAST_BACKOFF = { baseMs: 10, capMs: 100 };

async function until(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- Fault injection ---------------------------------------------------------------------

interface Faults {
  /** Checked after each frame the client sends: true cuts the connection before any reply can arrive. */
  cutAfterSend?: (frame: Frame) => boolean;
  /** Checked for each frame from the server: true drops it and cuts the connection. */
  cutOnReceive?: (frame: Frame) => boolean;
}

/** Wraps a transport, cutting connections where the test says, and lets the test pause reading. */
function faulty(inner: Transport, faults: Faults) {
  let current: FrameConnection | null = null;
  const transport: Transport = async (handlers) => {
    let cut = false;
    const connection = await inner({
      onFrame: (frame) => {
        if (cut) return;
        if (faults.cutOnReceive?.(frame)) {
          cut = true;
          connection.close();
          return;
        }
        handlers.onFrame(frame);
      },
      onClose: (reason) => handlers.onClose(reason),
    });
    current = connection;
    return {
      description: `faulty ${connection.description}`,
      send: (bytes) => {
        if (cut) return;
        connection.send(bytes);
        const [frame] = new FrameDecoder().push(bytes);
        if (faults.cutAfterSend?.(frame)) {
          cut = true; // the reply (an ack) is lost on the way back…
          setTimeout(() => connection.close(), 100); // …and the connection dies soon after
        }
      },
      close: () => connection.close(),
    };
  };
  return { transport, pause: () => current?.pause?.(), resume: () => current?.resume?.() };
}

// ---- Fixtures ----------------------------------------------------------------------------

describe("NCP client end to end", { skip: needsDatabase }, () => {
  let h: Harness;
  const clients: NcpClient[] = [];
  let names = 0;

  before(async () => (h = await Harness.start({ receiptAggregationMs: 100 })));
  after(async () => {
    await Promise.all(clients.map((client) => client.stop()));
    await h.stop();
  });

  const tls = () => tlsTransport({ host: "127.0.0.1", port: h.tcpPort, ca: h.cert, servername: "localhost" });

  async function register(name: string): Promise<Identity> {
    const username = `${name}${++names}`;
    const post = fetchPoster(h.baseUrl);
    const pending = await startRegistration(post, { username, email: `${username}@example.test`, deviceName: "test" });
    return completeRegistration(post, pending, h.mailbox.codes.get(`${username}@example.test`)!);
  }

  /**
   * Links a new device to an account the way a user does (SPEC.md §5.8): a
   * code from the primary device, a request from the new one, the fingerprints
   * compared, and approval. Uses `primary` if it's running, else starts it briefly.
   */
  async function secondDevice(identity: Identity, primary?: NcpClient): Promise<Identity> {
    const owner = primary ?? (await started(identity));
    const requested = owner.once("linkRequest");
    const { code } = await owner.createLinkCode();
    const pending = await startLink(fetchPoster(h.baseUrl), code, "second device");
    const [request] = await requested;
    assert.equal(request.fingerprint, pending.fingerprint, "both screens show the same fingerprint");
    await owner.approveLink(request.requestId);
    const linked = await finishLink(fetchGetter(h.baseUrl), pending, { pollMs: 20 });
    if (!primary) await owner.stop();
    return linked;
  }

  /** Gets an account back on a new device with an emailed code, as someone who cleared their browser would (SPEC.md §5.10). */
  async function recovered(identity: Identity): Promise<Identity> {
    const post = fetchPoster(h.baseUrl);
    const email = `${identity.username}@example.test`;
    const pending = await startRecovery(post, { email, deviceName: "new browser" });
    return completeRecovery(post, pending, h.mailbox.codes.get(email)!);
  }

  function client(identity: Identity, options: { transport?: Transport; store?: ClientStore } = {}): NcpClient {
    const created = new NcpClient({
      identity,
      transport: options.transport ?? tls(),
      store: options.store ?? new MemoryStore(),
      backoff: FAST_BACKOFF,
      log: process.env.NCP_DEBUG ? (line) => console.log(`${Date.now() % 100_000} ${line}`) : undefined,
    });
    clients.push(created);
    return created;
  }

  async function started(identity: Identity, options: { transport?: Transport; store?: ClientStore } = {}): Promise<NcpClient> {
    const created = client(identity, options);
    await created.start();
    await created.whenActive();
    return created;
  }

  const texts = (messages: StoredMessage[]) => messages.map((message) => message.text);
  const statusOf = (sender: NcpClient, message: StoredMessage) => sender.messages(message.conversationId).find((m) => m.msgId === message.msgId)!.status;

  // ---- The five guarantees ---------------------------------------------------------------

  it("delivers to a device that was offline when the message was sent", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const alice = await started(aliceId);
    const sent = await alice.sendText(bobId.accountId, "are you there?");
    await until(() => statusOf(alice, sent) === "sent", "the server accepted it");

    const bob = client(bobId);
    const caughtUp = bob.once("caughtUp");
    await bob.start();
    await caughtUp;
    const received = bob.messages(bob.conversationId(aliceId.accountId));
    assert.deepEqual(texts(received), ["are you there?"]);
    assert.equal(received[0].direction, "in");
    await until(() => statusOf(alice, sent) === "delivered", "alice sees ✓✓");
  });

  it("retries a send whose acknowledgement was lost, without duplicating it", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    let cuts = 0;
    const flaky = faulty(tls(), { cutAfterSend: (frame) => frame.type === FrameType.SEND && cuts++ === 0 });
    const alice = await started(aliceId, { transport: flaky.transport });
    const bob = await started(bobId);
    let activations = 0;
    alice.on("state", (state) => state === "active" && activations++);

    const sent = await alice.sendText(bobId.accountId, "exactly once");
    await until(() => statusOf(alice, sent) !== "pending", "the retried SEND is acknowledged (bob's ✓✓ may even arrive first)");
    assert.ok(activations >= 1, "alice had to reconnect");
    await until(() => bob.messages(bob.conversationId(aliceId.accountId)).length === 1, "bob has it");
    await pause(300);
    assert.equal(bob.messages(bob.conversationId(aliceId.accountId)).length, 1, "and only once");
    const { rows } = await h.query("SELECT count(*)::int AS n FROM accepted_sends WHERE account_id = $1", [aliceId.accountId.toString()]);
    assert.equal(rows[0].n, 1, "the server accepted it once");
  });

  it("loses nothing and duplicates nothing across repeated disconnects", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    // Every 7th new message is lost together with the connection, which dies
    // at once: not even the acks for the frames just before it get out. The
    // client still has to make progress, using its own high-water mark to skip
    // what it has already stored when the server redelivers it.
    const seen = new Set<bigint>();
    const cutOnReceive = (frame: Frame) => {
      const decoded = decodeFrame(frame);
      if (decoded?.type !== FrameType.DELIVER || seen.has(decoded.message.seq)) return false;
      seen.add(decoded.message.seq);
      return seen.size % 7 === 0;
    };
    const flaky = faulty(tls(), { cutOnReceive });
    const bob = await started(bobId, { transport: flaky.transport });
    let activations = 0;
    bob.on("state", (state) => state === "active" && activations++);
    const alice = await started(aliceId);

    const expected = Array.from({ length: 40 }, (_, i) => `m${i + 1}`);
    for (const text of expected) await alice.sendText(bobId.accountId, text);
    const conversation = bob.conversationId(aliceId.accountId);
    await until(() => bob.messages(conversation).length >= 40, "bob has all 40", 20_000);
    await pause(200);
    assert.deepEqual(texts(bob.messages(conversation)), expected, "every message, once, in order");
    assert.ok(activations >= 4, `bob reconnected ${activations} times`);
  });

  it("isn't slowed down by a recipient device that has stalled", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const bob2Id = await secondDevice(bobId);
    const stalled = faulty(tls(), {});
    const bob1 = await started(bobId, { transport: stalled.transport });
    const bob2 = await started(bob2Id);
    const alice = await started(aliceId);
    stalled.pause(); // bob's first device stops reading its socket

    const sent: StoredMessage[] = [];
    for (let i = 1; i <= 30; i++) sent.push(await alice.sendText(bobId.accountId, `n${i}`));
    const conversation = bob2.conversationId(aliceId.accountId);
    await until(() => sent.every((message) => statusOf(alice, message) !== "pending"), "alice's sends are all acknowledged");
    await until(() => bob2.messages(conversation).length === 30, "bob's other device has them all");
    assert.equal(bob1.messages(conversation).length, 0, "while the stalled device has nothing yet");

    stalled.resume();
    await until(() => bob1.messages(conversation).length === 30, "the stalled device catches up once it reads again");
  });

  it("shows ✓✓ only after the recipient device has stored the message", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const alice = await started(aliceId);
    const sent = await alice.sendText(bobId.accountId, "tell me when you have it");
    await until(() => statusOf(alice, sent) === "sent", "the server accepted it");

    // Bob's storage is slow: nothing is saved until the test opens the gate.
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    class SlowStore extends MemoryStore {
      override async save(state: Parameters<MemoryStore["save"]>[0]) {
        await gate;
        return super.save(state);
      }
    }
    const store = new SlowStore();
    const bob = await started(bobId, { store });
    await pause(500);
    assert.equal(statusOf(alice, sent), "sent", "bob's device has the frame but hasn't stored it: still one tick");
    assert.equal(store.saves, 0);

    open();
    await until(() => statusOf(alice, sent) === "delivered", "alice sees ✓✓");
    assert.ok(store.saves > 0, "bob's device stored it before saying so");

    await bob.markRead(bob.conversationId(aliceId.accountId));
    await until(() => statusOf(alice, sent) === "read", "alice sees it read");
  });

  // ---- Multi-device ----------------------------------------------------------------------

  it("keeps an account's devices in sync: sent copies and read state", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const alice2Id = await secondDevice(aliceId);
    const alice1 = await started(aliceId);
    const alice2 = await started(alice2Id);
    const bob = await started(bobId);
    const conversation = alice1.conversationId(bobId.accountId);

    await alice1.sendText(bobId.accountId, "from my laptop");
    await until(() => alice2.messages(conversation).length === 1, "alice's phone has a copy");
    const copy = alice2.messages(conversation)[0];
    assert.equal(copy.direction, "out");
    assert.equal(alice2.conversations().find((c) => c.conversationId === conversation)!.peerAccount, bobId.accountId.toString(), "in the right chat");

    await bob.sendText(aliceId.accountId, "got it");
    await until(() => alice1.messages(conversation).length === 2 && alice2.messages(conversation).length === 2, "both of alice's devices have the reply");
    await alice1.markRead(conversation);
    await until(() => alice2.messages(conversation).find((m) => m.text === "got it")!.read === true, "read on the laptop means read on the phone");
  });

  it("refreshes a stale device list and resends with the same message id", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const alice = await started(aliceId);
    const first = await alice.sendText(bobId.accountId, "before");
    await until(() => statusOf(alice, first) === "sent", "first message sent (bob's device list is cached)");

    const bob2Id = await secondDevice(bobId); // bob adds a phone; alice's cache doesn't know
    const second = await alice.sendText(bobId.accountId, "after");
    await until(() => statusOf(alice, second) === "sent", "accepted after refreshing the list");
    const bob2 = await started(bob2Id);
    await until(() => bob2.messages(bob2.conversationId(aliceId.accountId)).length === 1, "the new device got the later message");
  });

  // ---- Lifecycle and persistence ----------------------------------------------------------

  it("stops reconnecting when another connection for the same device takes over", async () => {
    const aliceId = await register("alice");
    const first = await started(aliceId);
    const replaced = first.once("state", (state) => state === "replaced");
    await started(aliceId);
    await replaced;
    await pause(300);
    assert.equal(first.state, "replaced", "and stays that way");
  });

  it("works the same over WebSocket", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const bob = await started(bobId, { transport: webSocketTransport(`ws://127.0.0.1:${h.httpPort}/v2/ws`) });
    const alice = await started(aliceId);
    await alice.sendText(bobId.accountId, "over websocket");
    await until(() => bob.messages(bob.conversationId(aliceId.accountId)).length === 1, "bob has it");
  });

  it("keeps history and queued messages across restarts with a file store", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ncp-client-"));
    try {
      const [aliceId, bobId] = [await register("alice"), await register("bob")];
      const aliceFile = path.join(directory, "alice.json");

      // Alice writes while offline: the server is unreachable.
      const unreachable: Transport = () => Promise.reject(new Error("no network"));
      const offline = client(aliceId, { transport: unreachable, store: new FileStore(aliceFile) });
      await offline.start();
      await offline.sendText(bobId.accountId, "written offline");
      await offline.stop();

      // Restarted with the network back, the queued message goes out.
      const alice = await started(aliceId, { store: new FileStore(aliceFile) });
      const bob = await started(bobId, { store: new FileStore(path.join(directory, "bob.json")) });
      await until(() => bob.messages(bob.conversationId(aliceId.accountId)).length === 1, "bob gets the queued message");
      await until(() => alice.outboxSize === 0, "alice's outbox is empty");
      const seq = bob.highWaterSeq;
      await bob.stop();

      // Bob restarts: history is there, nothing is delivered twice.
      const again = await started(bobId, { store: new FileStore(path.join(directory, "bob.json")) });
      await pause(300);
      assert.deepEqual(texts(again.messages(again.conversationId(aliceId.accountId))), ["written offline"]);
      assert.equal(again.highWaterSeq, seq);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("knows a new sender's name by the time it announces their first message", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const bob = await started(bobId);
    const alice = await started(aliceId);
    const arrived = bob.once("message", (message) => message.direction === "in");
    await alice.sendText(bobId.accountId, "it's me");
    await arrived;
    assert.equal(bob.username(aliceId.accountId), aliceId.username);
  });

  it("starts reporting presence once the first message creates the conversation", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const alice = await started(aliceId);
    await started(bobId);
    await alice.watchPresence([bobId.accountId]); // not contacts yet: the server reports nothing
    const reported = alice.once("presence", (update) => update.accountId === bobId.accountId);
    await alice.sendText(bobId.accountId, "now we share a conversation");
    assert.equal((await reported)[0].online, true);
  });

  // ---- Groups (SPEC.md §5.6) -------------------------------------------------------------

  it("runs a group chat: fan-out, synced copies, receipt counts, and message info", async () => {
    const [aliceId, bobId, carolId] = [await register("alice"), await register("bob"), await register("carol")];
    const alice2Id = await secondDevice(aliceId);
    const alice = await started(aliceId);
    const alice2 = await started(alice2Id);
    const bob = await started(bobId);
    const carol = await started(carolId);

    const group = await alice.createGroup("Study group", [bobId.accountId, carolId.accountId]);
    await until(() => carol.conversation(group)?.members?.length === 3 && bob.conversation(group)?.title === "Study group", "everyone knows the group");
    assert.equal(bob.messages(group)[0].system?.event, "created", "the creation is in the timeline");

    const sent = await alice.sendToConversation(group, "hello, group");
    for (const member of [bob, carol]) await until(() => member.messages(group).some((m) => m.text === "hello, group" && m.direction === "in"), "each member has it");
    await until(() => alice2.messages(group).some((m) => m.text === "hello, group" && m.direction === "out"), "alice's other device has her copy");
    await until(() => statusOf(alice, sent) === "delivered", "✓✓ once both members have it");

    await bob.markRead(group);
    await until(() => alice.messages(group).find((m) => m.msgId === sent.msgId)!.readCount === 1, "read by 1 of 2");
    assert.equal(statusOf(alice, sent), "delivered", "not read by all yet");
    await carol.markRead(group);
    await until(() => statusOf(alice, sent) === "read", "read by all");
    const mine = alice.messages(group).find((m) => m.msgId === sent.msgId)!;
    assert.deepEqual([mine.recipients, mine.deliveredCount, mine.readCount], [2, 2, 2]);

    const info = await alice.messageInfo(group, sent.msgId);
    assert.equal(info.recipients, 2);
    assert.ok(info.members.every((member) => member.readMs > 0));
  });

  it("looks up a group it was never told about before announcing its messages", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const alice = await started(aliceId);
    const group = await alice.createGroup("Added later", [bobId.accountId]);
    const bob2Id = await secondDevice(bobId); // a device that missed the creation notice
    const bob2 = await started(bob2Id);
    const arrived = bob2.once("message", (message) => message.text === "for all of bob's devices");
    await alice.sendToConversation(group, "for all of bob's devices");
    await arrived;
    const known = bob2.conversation(group)!;
    assert.equal(known.kind, "group");
    assert.equal(known.title, "Added later");
    assert.equal(known.members?.length, 2);
  });

  it("follows membership changes, and a removed member can no longer send", async () => {
    const [aliceId, bobId, carolId, daveId] = [await register("alice"), await register("bob"), await register("carol"), await register("dave")];
    const alice = await started(aliceId);
    const bob = await started(bobId);
    const carol = await started(carolId);
    const dave = await started(daveId);
    const group = await alice.createGroup("Club", [bobId.accountId, carolId.accountId]);

    await alice.addMembers(group, [daveId.accountId]);
    await until(() => dave.conversation(group)?.title === "Club" && dave.conversation(group)?.members?.length === 4, "dave learns the group");
    await alice.removeMembers(group, [carolId.accountId]);
    await until(() => carol.conversation(group)?.left === true, "carol learns she was removed");
    await assert.rejects(carol.sendToConversation(group, "hello?"), /not a member/);

    await until(() => bob.messages(group).filter((m) => m.direction === "system").length === 3, "bob saw all three changes");
    assert.deepEqual(
      bob.messages(group).map((m) => m.system?.event),
      ["created", "added", "removed"],
      "in order",
    );
    // Alice's next message goes under a new sender key, which carol isn't given.
    await alice.sendToConversation(group, "after carol left");
    for (const member of [bob, dave]) await until(() => member.messages(group).some((m) => m.text === "after carol left"), "the remaining members read it");
    assert.deepEqual(bob.conversation(group)!.members!.map((m) => m.accountId).sort(), [aliceId, bobId, daveId].map((id) => id.accountId.toString()).sort());
  });

  it("follows presence and typing through the client API", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const alice = await started(aliceId);
    await alice.sendText(bobId.accountId, "hi"); // creates the conversation they share
    await until(() => alice.outboxSize === 0, "sent");
    const online = alice.once("presence", (update) => update.accountId === bobId.accountId && update.online);
    await alice.watchPresence([bobId.accountId]);
    const bob = await started(bobId);
    await online;

    const typing = alice.once("typing", (event) => event.accountId === bobId.accountId);
    bob.setTyping(bob.conversationId(aliceId.accountId), true);
    assert.equal((await typing)[0].active, true);
  });

  it("stops showing someone as typing once their message arrives, even if the \"stopped\" notice was lost", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const [alice, bob] = [await started(aliceId), await started(bobId)];
    const conversation = alice.conversationId(bobId.accountId);
    await alice.sendText(bobId.accountId, "hi"); // creates the conversation they share
    await until(() => bob.messages(conversation).length === 1, "bob has it");

    const seen: string[] = [];
    alice.on("typing", (event) => seen.push(event.active ? "typing" : "stopped"));
    alice.on("message", (message) => seen.push(message.text));
    bob.setTyping(conversation, true);
    await until(() => seen.length === 1, "alice sees bob typing");
    bob.setTyping(conversation, false); // within a second of the first, so the relay drops it
    await bob.sendText(aliceId.accountId, "quick reply");
    await bob.sendText(aliceId.accountId, "and another");
    await until(() => seen.includes("and another"), "alice has both replies");
    assert.deepEqual(seen, ["typing", "stopped", "quick reply", "and another"], "stopped once, before the message shows");
  });

  // ---- End-to-end encryption (SPEC.md §5.7, §5.8) ------------------------------------------

  it("stores and relays only ciphertext, for direct and group messages", async () => {
    const [aliceId, bobId, carolId] = [await register("alice"), await register("bob"), await register("carol")];
    const alice = await started(aliceId);
    const marker = `marker-${uuidv7().join("")}`;
    const group = await alice.createGroup("Secrets", [bobId.accountId, carolId.accountId]);
    const direct = await alice.sendText(bobId.accountId, `${marker} direct`);
    const shared = await alice.sendToConversation(group, `${marker} group`);
    await until(() => statusOf(alice, direct) === "sent" && statusOf(alice, shared) === "sent", "both accepted");

    // Bob and carol are offline, so it's all still on the server: look at everything it has.
    const { rows } = await h.query<{ bytes: Buffer }>("SELECT envelope AS bytes FROM inbox_entries UNION ALL SELECT body FROM message_payloads");
    assert.ok(rows.length >= 3);
    assert.ok(rows.every((row) => !row.bytes.includes(Buffer.from(marker))), "no plaintext in the database");
    assert.ok(h.logs.every((line) => !line.includes(marker)), "or in the server's log");

    const bob = await started(bobId);
    await until(() => bob.messages(bob.conversationId(aliceId.accountId)).some((m) => m.text === `${marker} direct`), "bob decrypts the direct message");
    await until(() => bob.messages(group).some((m) => m.text === `${marker} group`), "and the group message");
  });

  it("gives both people the same safety number", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const [alice, bob] = [await started(aliceId), await started(bobId)];
    const fromAlice = await alice.safetyNumber(bobId.accountId);
    assert.match(fromAlice!, /^(\d{5} ){11}\d{5}$/);
    assert.equal(await bob.safetyNumber(aliceId.accountId), fromAlice);
  });

  it("fails closed when the server adds a device the account didn't sign", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const alice = await started(aliceId);
    const first = await alice.sendText(bobId.accountId, "hello");
    await until(() => statusOf(alice, first) === "sent", "the first message went out");

    const ghost = generateDeviceKeys(); // a malicious server quietly gives bob another device…
    const ghostId = await h.addDevice(bobId.accountId, ghost.publicKey);
    const second = await alice.sendText(bobId.accountId, "for bob's eyes only");
    await until(() => statusOf(alice, second) === "failed", "…and alice's client refuses to send");
    assert.match(alice.messages(second.conversationId).find((m) => m.msgId === second.msgId)!.error!, /didn't sign/);
    assert.equal(alice.messages(second.conversationId).find((m) => m.msgId === second.msgId)!.errorCode, "UNSIGNED_DEVICE");
    assert.equal(await h.inboxCount({ accountId: bobId.accountId, deviceId: ghostId }), 0, "the ghost device got nothing");
  });

  it("recovers an account: groups come back, history doesn't, and contacts must accept the new key first", async () => {
    const [aliceId, bobId, carolId] = [await register("alice"), await register("bob"), await register("carol")];
    const [alice, bob, carol] = [await started(aliceId), await started(bobId), await started(carolId)];
    const direct = alice.conversationId(bobId.accountId);
    const group = await bob.createGroup("Networks", [aliceId.accountId, carolId.accountId]);
    await until(() => alice.conversation(group)?.title === "Networks" && carol.conversation(group)?.title === "Networks", "everyone is in the group");
    await bob.sendToConversation(group, "hello all"); // so carol knows his key, too
    await until(() => carol.messages(group).some((m) => m.text === "hello all"), "carol has heard from bob");
    await alice.sendText(bobId.accountId, "before");
    await until(() => bob.messages(direct).length === 1, "bob read it");
    await alice.sendToConversation(group, "before, to the group");
    await until(() => bob.messages(group).some((m) => m.text === "before, to the group"), "and this");
    const before = await alice.safetyNumber(bobId.accountId);

    // Bob clears his browser: a new device, with nothing but the emailed code.
    const signedOut = bob.once("state", (state) => state === "revoked");
    const newId = await recovered(bobId);
    await signedOut;
    assert.deepEqual([newId.accountId, newId.username, newId.primary, newId.deviceId], [bobId.accountId, bobId.username, true, 2]);
    const bob2 = await started(newId);
    await until(() => bob2.conversation(group)?.title === "Networks" && Boolean(bob2.conversation(direct)), "his chats are listed before anyone writes in them");
    assert.equal(bob2.conversation(group)!.members!.find((m) => m.accountId === bobId.accountId.toString())!.role, "admin");
    assert.equal(bob2.messages(direct).length + bob2.messages(group).length, 0, "but not the old messages");
    await until(() => bob2.username(aliceId.accountId) === aliceId.username, "with names");

    // Alice doesn't know yet. Her message isn't sent to the lost key, nor silently to the new one.
    const paused = await alice.sendText(bobId.accountId, "are you there?");
    await until(() => statusOf(alice, paused) === "failed", "held back");
    assert.match(alice.messages(direct).find((m) => m.msgId === paused.msgId)!.error!, new RegExp(`^${bobId.username}'s safety number changed`), "saying whose key it is");
    assert.equal(alice.keyChanged(bobId.accountId), true);
    assert.ok(alice.messages(direct).some((m) => m.system?.event === "safety-number-changed"), "and her chat says why");
    const toGroup = await alice.sendToConversation(group, "anyone?");
    await until(() => statusOf(alice, toGroup) === "failed", "the group is held back too");

    const after = await alice.safetyNumber(bobId.accountId);
    assert.notEqual(after, before);
    assert.equal(after, await bob2.safetyNumber(aliceId.accountId), "both see the same new number");
    await alice.acceptKeyChange(bobId.accountId);
    await alice.sendText(bobId.accountId, "welcome back");
    await alice.sendToConversation(group, "bob is back");
    await until(() => bob2.messages(direct).some((m) => m.text === "welcome back") && bob2.messages(group).some((m) => m.text === "bob is back"), "bob gets both");
    await until(() => carol.messages(group).some((m) => m.text === "bob is back"), "and so does carol, who hasn't noticed a thing");

    assert.deepEqual(
      alice.messages(direct).map((m) => m.system?.event ?? m.text),
      ["before", "are you there?", "safety-number-changed", "welcome back"],
      "the message that failed and the notice stay where they happened, not below everything newer",
    );

    // Carol hears from him first: she can read it, and is told his key changed.
    const told = carol.once("keyChange", (account) => account === bobId.accountId);
    await bob2.sendToConversation(group, "new browser, same me");
    await told;
    await until(() => carol.messages(group).some((m) => m.text === "new browser, same me"), "carol reads it");
    assert.equal(carol.keyChanged(bobId.accountId), true, "but accepts nothing on her own");
  });

  it("lets a recovered device link others, and shuts out devices that were offline during the recovery", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const phoneId = await secondDevice(bobId);
    const newId = await recovered(bobId);
    for (const old of [bobId, phoneId]) {
      const refused = client(old);
      const rejected = refused.once("state", (state) => state === "rejected");
      await refused.start();
      await rejected;
    }
    const bob2 = await started(newId);
    const tabletId = await secondDevice(newId, bob2);
    assert.deepEqual([tabletId.deviceId, tabletId.primary], [4, false]);
    assert.deepEqual((await bob2.ownDevices()).map((d) => [d.deviceId, d.primary, d.verified]), [[3, true, true], [4, false, true]]);
    const [alice, tablet] = [await started(aliceId), await started(tabletId)];
    await alice.sendText(bobId.accountId, "to both of them");
    const direct = alice.conversationId(bobId.accountId);
    await until(() => bob2.messages(direct).length === 1 && tablet.messages(direct).length === 1, "both of bob's devices read it");
  });

  it("still knows the primary in identities saved before recovery existed", async () => {
    const saved = serializeIdentity(await register("alice"));
    delete saved.primary;
    assert.equal(parseIdentity(saved).primary, true);
    assert.equal(parseIdentity({ ...saved, device_id: 2 }).primary, false);
    assert.equal(parseIdentity({ ...saved, device_id: 2, primary: true }).primary, true);
  });

  it("notices a key the server swapped in, and won't send to it until the change is accepted", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const alice = await started(aliceId);
    const first = await alice.sendText(bobId.accountId, "hi bob");
    await until(() => statusOf(alice, first) === "sent", "sent");
    const before = await alice.safetyNumber(bobId.accountId);

    const changed = alice.once("keyChange");
    const impostor = generateDeviceKeys();
    await h.query("UPDATE devices SET signing_key = $2 WHERE account_id = $1 AND device_id = 1", [bobId.accountId.toString(), Buffer.from(impostor.publicKey)]);
    const after = await alice.safetyNumber(bobId.accountId);
    await changed;
    assert.notEqual(after, before, "the safety number changed");
    assert.ok(alice.messages(first.conversationId).some((m) => m.system?.event === "safety-number-changed"), "and the chat says so");

    const blocked = await alice.sendText(bobId.accountId, "is this still you?");
    await until(() => statusOf(alice, blocked) === "failed", "not sent");
    assert.match(alice.messages(first.conversationId).find((m) => m.msgId === blocked.msgId)!.error!, /safety number/);
    await alice.acceptKeyChange(bobId.accountId);
    assert.equal(alice.keyChanged(bobId.accountId), false);
  });

  it("never shows a replayed or altered message as genuine", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const alice = await started(aliceId);
    const sent = await alice.sendText(bobId.accountId, "say it once");
    await until(() => statusOf(alice, sent) === "sent", "sent");

    // The server delivers it to bob twice more: once as it was, once under another msg_id.
    const { rows } = await h.query<{ seq: string; envelope: Buffer }>("SELECT seq, envelope FROM inbox_entries WHERE account_id = $1 AND device_id = 1", [bobId.accountId.toString()]);
    assert.equal(rows.length, 1);
    const altered = fromBinary(EnvelopeSchema, rows[0].envelope);
    altered.msgId = uuidv7();
    for (const [offset, envelope] of [
      [1, rows[0].envelope],
      [2, Buffer.from(toBinary(EnvelopeSchema, create(EnvelopeSchema, altered)))],
    ] as const) {
      await h.query(
        `INSERT INTO inbox_entries (account_id, device_id, seq, envelope, expires_at) VALUES ($1, 1, $2, $3, NOW() + INTERVAL '1 day')`,
        [bobId.accountId.toString(), (BigInt(rows[0].seq) + BigInt(offset)).toString(), envelope],
      );
    }
    await h.query("UPDATE devices SET next_inbox_seq = next_inbox_seq + 2 WHERE account_id = $1 AND device_id = 1", [bobId.accountId.toString()]);

    const bob = await started(bobId);
    const conversation = bob.conversationId(aliceId.accountId);
    await until(() => bob.messages(conversation).length === 2, "bob processed all three deliveries");
    const [genuine, forged] = bob.messages(conversation);
    assert.equal(genuine.text, "say it once");
    assert.equal(forged.text, "", "the copy under a new msg_id doesn't decrypt");
    assert.ok(forged.undecryptable);
  });

  it("links a device that reads new messages straight away, and revokes it", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const alice = await started(aliceId);
    const alice2Id = await secondDevice(aliceId, alice);
    const alice2 = await started(alice2Id);
    const bob = await started(bobId);
    const conversation = alice.conversationId(bobId.accountId);

    await bob.sendText(aliceId.accountId, "to both of alice's devices");
    await until(() => alice2.messages(conversation).length === 1, "the linked device reads it");
    assert.deepEqual(
      (await alice.ownDevices()).map((device) => [device.deviceId, device.verified, device.name]),
      [
        [1, true, undefined],
        [alice2Id.deviceId, true, "second device"],
      ],
    );

    const revoked = alice2.once("state", (state) => state === "revoked");
    await alice.revokeDevice(alice2Id.deviceId);
    await revoked;
    await bob.sendText(aliceId.accountId, "only the laptop now");
    await until(() => alice.messages(conversation).length === 2, "alice's primary gets it");
    assert.equal(alice2.messages(conversation).length, 1, "the revoked device doesn't");
  });
});
