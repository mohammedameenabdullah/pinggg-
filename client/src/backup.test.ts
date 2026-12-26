/** Encrypted chat backups (SPEC.md §5.11): the file format, and a phone that's wiped and signed in again. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, afterEach, before, describe, it } from "node:test";
import { Harness, needsDatabase } from "@network-chat/server/test-support";
import { BackupError, backupInfo, mergeHistory, openBackup, sealBackup, type History } from "./backup.js";
import { NcpClient } from "./client.js";
import { bytesSource } from "./crypto/media.js";
import type { Identity } from "./identity.js";
import { MemoryMediaFiles } from "./media.js";
import { nodeHttp } from "./node/http.js";
import { tlsTransport } from "./node/tls.js";
import { completeRecovery, completeRegistration, fetchPoster, startRecovery, startRegistration } from "./register.js";
import { emptyState, MemoryStore, type StoredMessage } from "./store.js";
import type { FrameConnection, Transport } from "./transport.js";

const code = (expected: string) => (error: unknown) => error instanceof BackupError && error.code === expected;

const message = (msgId: string, over: Partial<StoredMessage> = {}): StoredMessage => ({
  msgId, conversationId: "c1", senderAccount: "2", senderDevice: 1, text: `text ${msgId}`, direction: "in", time: 1, convSeq: "1", read: true, ...over,
});
const history = (messages: StoredMessage[], over: Partial<History> = {}): History => ({
  conversations: { c1: { kind: "direct", peerAccount: "2", messages } }, profiles: { "2": "bob" }, ...over,
});

describe("backup files", () => {
  const key = randomBytes(32);

  it("opens with the account's key, and says whose it is and how old without one", async () => {
    const original = history([message("a", { text: "héllo 👋" })]);
    const file = await sealBackup(key, 7n, original, 1_700_000_000_000);
    assert.deepEqual(backupInfo(file), { accountId: 7n, createdMs: 1_700_000_000_000 });
    assert.deepEqual(await openBackup(key, 7n, file), original);
    assert.equal(Buffer.from(file).includes("bob"), false);
  });

  it("never encrypts two backups with the same key", async () => {
    const [a, b] = [await sealBackup(key, 7n, history([]), 1), await sealBackup(key, 7n, history([]), 1)];
    assert.notDeepEqual(a.subarray(-32), b.subarray(-32));
  });

  it("refuses the wrong key, another account's backup, a changed byte anywhere, and files that aren't backups", async () => {
    const file = await sealBackup(key, 7n, history([message("a")]));
    await assert.rejects(openBackup(randomBytes(32), 7n, file), code("DAMAGED_BACKUP"));
    await assert.rejects(openBackup(key, 8n, file), code("OTHER_ACCOUNT"));
    for (const at of [20, 40, 60, file.length - 1]) {
      const changed = file.slice();
      changed[at] ^= 1;
      await assert.rejects(openBackup(key, 7n, changed), code("DAMAGED_BACKUP"), `byte ${at}`);
    }
    await assert.rejects(openBackup(key, 7n, file.subarray(0, file.length - 5)), code("DAMAGED_BACKUP"));
    await assert.rejects(openBackup(key, 7n, randomBytes(500)), code("NOT_A_BACKUP"));
    await assert.rejects(openBackup(key, 7n, new Uint8Array()), code("NOT_A_BACKUP"));
  });
});

describe("restoring into a device that already has some history", () => {
  const always = () => true;

  it("puts old messages where they belong, once", () => {
    const state = emptyState();
    state.conversations.c1 = { kind: "direct", peerAccount: "2", messages: [message("c", { convSeq: "3" }), message("b", { convSeq: "2", text: "already here" })].reverse() };
    const saved = () => history([message("a", { convSeq: "1" }), message("b", { convSeq: "2" })]);
    assert.equal(mergeHistory(state, saved(), always), 1);
    assert.equal(mergeHistory(state, saved(), always), 0, "a second time changes nothing");
    assert.deepEqual(state.conversations.c1.messages.map((m) => m.msgId), ["a", "b", "c"]);
    assert.equal(state.conversations.c1.messages[1].text, "already here");
    assert.equal(state.profiles["2"], "bob");
  });

  it("shows what was still waiting to be sent as not sent: the device that would have sent it is gone", () => {
    const state = emptyState();
    mergeHistory(state, history([message("a"), message("d", { direction: "out", senderAccount: "1", convSeq: undefined, status: "pending", time: 9 })]), always);
    assert.deepEqual(state.conversations.c1.messages.map((m) => [m.msgId, m.status, m.afterSeq]), [["a", undefined, undefined], ["d", "failed", "1"]]);
  });

  it("marks a group as left if the server no longer lists this account in it", () => {
    const state = emptyState();
    const group = (title: string) => ({ kind: "group" as const, peerAccount: "", title, members: [], messages: [message("a")] });
    mergeHistory(state, { conversations: { in: group("in"), out: group("out") }, profiles: {} }, (id) => id === "in");
    assert.deepEqual([state.conversations.in.left, state.conversations.out.left], [undefined, true]);
  });
});

describe("a phone that's wiped (SPEC.md §5.11)", { skip: needsDatabase }, () => {
  let h: Harness;
  let names = 0;
  const clients: NcpClient[] = [];
  const closers: (() => void)[] = [];
  before(async () => (h = await Harness.start()));
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.stop()));
    closers.splice(0).forEach((close) => close());
  });
  after(() => h.stop());

  const until = async (check: () => boolean, what: string) => {
    const deadline = Date.now() + 10_000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const tls = () => tlsTransport({ host: "127.0.0.1", port: h.tcpPort, ca: h.cert, servername: "localhost" });

  async function register(name: string): Promise<Identity> {
    const username = `${name}${++names}`;
    const post = fetchPoster(h.baseUrl);
    const pending = await startRegistration(post, { username, email: `${username}@example.test`, deviceName: "phone" });
    return completeRegistration(post, pending, h.mailbox.codes.get(`${username}@example.test`)!);
  }
  async function signInAgain(identity: Identity): Promise<Identity> {
    const post = fetchPoster(h.baseUrl);
    const email = `${identity.username}@example.test`;
    const pending = await startRecovery(post, { email, deviceName: "phone, reinstalled" });
    return completeRecovery(post, pending, h.mailbox.codes.get(email)!);
  }
  async function started(identity: Identity, options: { store?: MemoryStore; keepUpToBytes?: number; transport?: Transport } = {}): Promise<NcpClient> {
    const http = nodeHttp();
    closers.push(() => http.close());
    const client = new NcpClient({
      identity,
      transport: options.transport ?? tls(),
      store: options.store ?? new MemoryStore(),
      backoff: { baseMs: 10, capMs: 100 },
      media: { http, files: new MemoryMediaFiles(), baseUrl: h.baseUrl, keepUpToBytes: options.keepUpToBytes },
    });
    clients.push(client);
    await client.start();
    await client.whenActive();
    return client;
  }

  it("gets its chats back after signing in again, and they carry on from there", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const [alice, bob] = [await started(aliceId), await started(bobId)];
    const direct = alice.conversationId(bobId.accountId);
    const [stays, leaves] = [await alice.createGroup("Stays", [bobId.accountId]), await alice.createGroup("Leaves", [bobId.accountId])];
    await alice.sendText(bobId.accountId, "one");
    await until(() => bob.messages(direct).length === 1, "bob has it");
    await bob.sendText(aliceId.accountId, "two");
    await bob.sendFile({ peer: aliceId.accountId }, bytesSource(Buffer.from("a photo")), { fileName: "photo.jpg", contentType: "image/jpeg" });
    await until(() => alice.messages(direct).filter((m) => m.convSeq).length === 3, "alice has both");
    await alice.sendToConversation(stays, "hello group");
    await until(() => bob.messages(stays).some((m) => m.text === "hello group") && Boolean(bob.conversation(leaves)), "bob is in both groups");

    const file = await bob.createBackup();
    for (const secret of ["one", "two", "photo.jpg", "Stays", aliceId.username]) assert.equal(Buffer.from(file).includes(secret), false, secret);

    // The app is uninstalled. While it's gone, bob is taken out of one group.
    await bob.stop();
    await alice.removeMembers(leaves, [bobId.accountId]);
    const bob2 = await started(await signInAgain(bobId));
    assert.equal(bob2.messages(direct).length, 0);
    assert.equal(await bob2.restoreBackup(file), bob.messages(direct).length + bob.messages(stays).length + bob.messages(leaves).length);

    assert.deepEqual(bob2.messages(direct).map((m) => m.text || m.attachment!.fileName), ["one", "two", "photo.jpg"]);
    assert.equal(bob2.username(aliceId.accountId), aliceId.username);
    assert.deepEqual([Boolean(bob2.conversation(stays)!.left), Boolean(bob2.conversation(leaves)!.left)], [false, true]);
    const photo = bob2.messages(direct)[2];
    const parts: Uint8Array[] = [];
    await bob2.downloadAttachment(direct, photo.msgId, async (chunk) => void parts.push(chunk.slice()));
    assert.equal(Buffer.concat(parts).toString(), "a photo", "files the server still has can be fetched with the restored keys");

    await bob2.sendText(aliceId.accountId, "back again");
    await until(() => alice.messages(direct).some((m) => m.text === "back again"), "alice hears from him");
    assert.deepEqual(bob2.messages(direct).map((m) => m.text || m.attachment!.fileName), ["one", "two", "photo.jpg", "back again"], "new messages come after the old ones");
    assert.equal(await bob2.restoreBackup(file), 0, "restoring twice adds nothing");
  });

  it("can't be opened by anyone else, even someone the server gives a key to", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const [alice, bob] = [await started(aliceId), await started(bobId)];
    await assert.rejects(alice.restoreBackup(await bob.createBackup()), code("OTHER_ACCOUNT"));
    const { rows } = await h.query<{ key: Buffer }>("SELECT key FROM backup_keys WHERE account_id = ANY($1)", [[aliceId.accountId, bobId.accountId]]);
    assert.equal(rows.length, 2);
    assert.notDeepEqual(rows[0].key, rows[1].key);
  });

  it("writes a backup offline once it has the key", async () => {
    const store = new MemoryStore();
    const bobId = await register("bob");
    const bob = await started(bobId, { store });
    await bob.createBackup();
    await bob.stop();
    const offline = new NcpClient({ identity: bobId, transport: () => Promise.reject(new Error("no network")), store, backoff: { baseMs: 10, capMs: 100 } });
    clients.push(offline);
    await offline.start();
    assert.equal(backupInfo(await offline.createBackup())!.accountId, bobId.accountId);
  });

  it("keeps small files on the device, so they still open once the server has deleted them", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const [alice, bob] = [await started(aliceId, { keepUpToBytes: 1024 * 1024 }), await started(bobId, { keepUpToBytes: 1024 * 1024 })];
    const direct = alice.conversationId(bobId.accountId);
    const photo = randomBytes(50_000);
    const sent = await alice.sendFile({ peer: bobId.accountId }, bytesSource(photo), { fileName: "photo.jpg" });
    await until(() => bob.messages(direct).some((m) => m.attachment?.mediaId), "bob has the message");
    const open = async (client: NcpClient) => {
      const parts: Uint8Array[] = [];
      await client.downloadAttachment(direct, sent.msgId, async (chunk) => void parts.push(chunk.slice()));
      return Buffer.concat(parts);
    };
    assert.ok((await open(bob)).equals(photo));
    await h.query("DELETE FROM media_uploads");
    assert.ok((await open(bob)).equals(photo), "the copy bob downloaded");
    assert.ok((await open(alice)).equals(photo), "the copy alice sent");
  });

  it("notices a connection that died while the app was asleep as soon as it wakes", async () => {
    let connections = 0;
    let deaf = false;
    const real = tls();
    const transport: Transport = async (handlers) => {
      connections++;
      const link: FrameConnection = await real({ onClose: handlers.onClose, onFrame: (frame) => void (deaf || handlers.onFrame(frame)) });
      return link;
    };
    const bob = await started(await register("bob"), { transport });
    bob.checkConnection(200);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(connections, 1, "a working connection is left alone");
    deaf = true; // the network path is gone, and nothing says so: heartbeats alone would take a minute
    const lost = bob.once("state", (state) => state === "offline");
    bob.checkConnection(200);
    await lost;
    deaf = false;
    await bob.whenActive();
    assert.equal(connections, 2);
  });
});
