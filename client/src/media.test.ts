/**
 * Files end to end (SPEC.md §5.9): real clients, a real relay and
 * PostgreSQL (TEST_DATABASE_URL), and a TCP proxy in front of the media
 * service that drops connections and throttles bandwidth, the way real
 * networks fail. The real-time connections go straight to the relay, so the
 * tests also show that a struggling upload never gets in the way of chat.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Harness, needsDatabase } from "@network-chat/server/test-support";
import { NcpClient } from "./client.js";
import { bytesSource } from "./crypto/media.js";
import type { Identity } from "./identity.js";
import { MediaFailure, MemoryMediaFiles, type MediaFiles } from "./media.js";
import { FileStore } from "./node/fileStore.js";
import { nodeHttp } from "./node/http.js";
import { DirectoryMediaFiles } from "./node/mediaFiles.js";
import { tlsTransport } from "./node/tls.js";
import { completeRegistration, fetchPoster, startRegistration } from "./register.js";
import { MemoryStore, type ClientStore, type StoredMessage } from "./store.js";

const FAST_BACKOFF = { baseMs: 10, capMs: 100 };
const CHUNK = 64 * 1024;

async function until(check: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * A TCP proxy in front of the relay's HTTP port that fails on purpose: it can
 * cut each connection after a budget of bytes in either direction, and pace
 * client-to-server bytes to a rate (pausing the client's socket, so TCP's own
 * flow control slows the sender down).
 */
class FaultyProxy {
  port = 0;
  connections = 0;
  cuts = 0;
  /** Each connection is cut once this many bytes went client → server (null: never). */
  cutUpAfter: number | null = null;
  /** …or server → client. */
  cutDownAfter: number | null = null;
  /** Client → server bytes per second (null: as fast as possible). */
  upRate: number | null = null;
  private readonly sockets = new Set<net.Socket>();
  private readonly server: net.Server;

  private constructor(targetPort: number) {
    this.server = net.createServer((client) => {
      this.connections++;
      const upstream = net.connect(targetPort, "127.0.0.1");
      const budget = { up: this.cutUpAfter, down: this.cutDownAfter };
      const cut = () => {
        this.cuts++;
        client.destroy();
        upstream.destroy();
      };
      for (const socket of [client, upstream]) {
        this.sockets.add(socket);
        socket.on("close", () => {
          this.sockets.delete(socket);
          client.destroy();
          upstream.destroy();
        });
        socket.on("error", () => {});
      }
      const forward = (from: net.Socket, to: net.Socket, direction: "up" | "down") =>
        from.on("data", (chunk: Buffer) => {
          const left = budget[direction];
          if (left !== null && chunk.length >= left) {
            to.write(chunk.subarray(0, left), cut); // part of the chunk gets through, then the connection dies
            budget[direction] = 0;
            return;
          }
          if (left !== null) budget[direction] = left - chunk.length;
          const flowing = to.write(chunk);
          if (direction === "up" && this.upRate) {
            from.pause();
            setTimeout(() => from.resume(), (chunk.length / this.upRate) * 1000);
          } else if (!flowing) {
            from.pause();
            to.once("drain", () => from.resume());
          }
        });
      forward(client, upstream, "up");
      forward(upstream, client, "down");
    });
  }

  static async start(targetPort: number): Promise<FaultyProxy> {
    const proxy = new FaultyProxy(targetPort);
    await new Promise<void>((resolve) => proxy.server.listen(0, "127.0.0.1", resolve));
    proxy.port = (proxy.server.address() as net.AddressInfo).port;
    return proxy;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise((resolve) => this.server.close(resolve));
  }
}

describe("files end to end (SPEC.md §5.9)", { skip: needsDatabase }, () => {
  let h: Harness;
  let scratch: string;
  const clients: NcpClient[] = [];
  const closers: (() => void | Promise<void>)[] = [];
  let names = 0;

  before(async () => {
    h = await Harness.start({ maxMediaBytes: 4 * 1024 * 1024 });
    scratch = await mkdtemp(path.join(tmpdir(), "ncp-media-client-"));
  });
  after(async () => {
    await Promise.all(clients.map((client) => client.stop()));
    for (const close of closers) await close();
    await h.stop();
    await rm(scratch, { recursive: true, force: true });
  });

  async function register(name: string): Promise<Identity> {
    const username = `${name}${++names}`;
    const post = fetchPoster(h.baseUrl);
    const pending = await startRegistration(post, { username, email: `${username}@example.test`, deviceName: "test" });
    return completeRegistration(post, pending, h.mailbox.codes.get(`${username}@example.test`)!);
  }

  async function started(identity: Identity, options: { mediaUrl?: string; store?: ClientStore; files?: MediaFiles } = {}): Promise<NcpClient> {
    const http = nodeHttp();
    closers.push(() => http.close());
    const created = new NcpClient({
      identity,
      transport: tlsTransport({ host: "127.0.0.1", port: h.tcpPort, ca: h.cert, servername: "localhost" }),
      store: options.store ?? new MemoryStore(),
      backoff: FAST_BACKOFF,
      media: { http, files: options.files ?? new MemoryMediaFiles(), baseUrl: options.mediaUrl ?? h.baseUrl, chunkBytes: CHUNK },
      log: process.env.NCP_DEBUG ? (line) => console.log(`${Date.now() % 100_000} ${line}`) : undefined,
    });
    clients.push(created);
    await created.start();
    await created.whenActive();
    return created;
  }

  const fileIn = (client: NcpClient, conversationId: string) => () => client.messages(conversationId).find((m) => m.attachment?.mediaId);

  async function download(client: NcpClient, message: StoredMessage): Promise<Buffer> {
    const parts: Uint8Array[] = [];
    await client.downloadAttachment(message.conversationId, message.msgId, async (chunk) => void parts.push(chunk.slice()));
    return Buffer.concat(parts);
  }

  async function proxy(): Promise<FaultyProxy> {
    const created = await FaultyProxy.start(h.httpPort);
    closers.push(() => created.stop());
    return created;
  }

  it("sends a file encrypted on the device: the server stores only a padded blob, and the recipient decrypts it", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const alice = await started(aliceId);
    const bob = await started(bobId);
    const file = Buffer.from("confidential quarterly numbers ".repeat(10_000));
    const connections = h.server.httpConnections;

    const sent = await alice.sendFile({ peer: bobId.accountId }, bytesSource(file), { fileName: "plans.txt", contentType: "text/plain", caption: "the plans" });
    assert.equal(sent.status, "pending");
    const conversationId = alice.conversationId(bobId.accountId);
    await until(() => Boolean(fileIn(bob, conversationId)()), "bob has the file message");
    const received = fileIn(bob, conversationId)()!;
    assert.equal(received.text, "the plans");
    assert.equal(received.attachment!.fileName, "plans.txt");
    assert.equal(received.attachment!.size, file.length);
    assert.ok(h.server.httpConnections - connections <= 2, "the chunks shared a keep-alive connection");

    assert.ok((await download(bob, received)).equals(file));
    assert.equal(fileIn(bob, conversationId)()!.attachment!.downloaded, true);
    await until(() => alice.messages(conversationId).find((m) => m.msgId === sent.msgId)?.status === "delivered", "alice sees ✓✓");

    // What the server holds: a blob of the padded size, with no plaintext in it, and no key anywhere.
    const id = Buffer.from(received.attachment!.mediaId!, "hex");
    const blob = await readFile(h.server.media.blobs.path(id));
    assert.equal(blob.length, received.attachment!.ciphertextSize);
    assert.ok(blob.length > file.length, "padded, and a tag per segment");
    assert.equal(blob.includes("confidential"), false);
    const { rows } = await h.query<{ sha256: Buffer }>("SELECT sha256 FROM media_uploads WHERE id = $1", [id]);
    assert.equal(rows.length, 1);
    const key = Buffer.from(received.attachment!.key, "hex");
    const dump = (await h.query<{ dump: string }>("SELECT string_agg(t::text, '') AS dump FROM media_uploads t")).rows[0].dump;
    assert.equal(dump.includes(key.toString("hex")), false);
    assert.equal(h.logs.join("\n").includes("plans.txt") || h.logs.join("\n").includes("the plans"), false);
  });

  it("resumes an upload across dropped connections, resending at most the chunk in flight", async (t) => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const faulty = await proxy();
    faulty.cutUpAfter = 150_000; // every connection dies after ~2 chunks
    const alice = await started(aliceId, { mediaUrl: faulty.url });
    const bob = await started(bobId);
    const file = randomBytes(1024 * 1024);
    const received = h.server.media.stats.bytesReceived;

    await alice.sendFile({ peer: bobId.accountId }, bytesSource(file), { fileName: "photo.raw" });
    const conversationId = alice.conversationId(bobId.accountId);
    await until(() => Boolean(fileIn(bob, conversationId)()), "bob has the file message", 30_000);
    const message = fileIn(bob, conversationId)()!;
    assert.ok(faulty.cuts >= 3, `connections cut ${faulty.cuts} times`);
    const extra = h.server.media.stats.bytesReceived - received - message.attachment!.ciphertextSize;
    assert.ok(extra <= faulty.cuts * CHUNK, `${extra} bytes resent over ${faulty.cuts} cuts: no more than the chunk in flight each time`);
    t.diagnostic(`${message.attachment!.ciphertextSize} B blob, ${faulty.cuts} connections cut, ${extra} B resent`);
    assert.ok((await download(bob, message)).equals(file));
  });

  it("resumes a download across dropped connections with byte ranges", async (t) => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const faulty = await proxy();
    faulty.cutDownAfter = 150_000;
    const alice = await started(aliceId);
    const bob = await started(bobId, { mediaUrl: faulty.url });
    const file = randomBytes(700_000);
    await alice.sendFile({ peer: bobId.accountId }, bytesSource(file), { fileName: "clip.bin" });
    const conversationId = alice.conversationId(bobId.accountId);
    await until(() => Boolean(fileIn(bob, conversationId)()), "bob has the file message");
    const sent = h.server.media.stats.bytesSent;
    const message = fileIn(bob, conversationId)()!;
    assert.ok((await download(bob, message)).equals(file));
    assert.ok(faulty.cuts >= 3, `connections cut ${faulty.cuts} times`);
    const extra = h.server.media.stats.bytesSent - sent - message.attachment!.ciphertextSize;
    assert.ok(extra <= faulty.cuts * CHUNK, `${extra} bytes sent again over ${faulty.cuts} cuts`);
    t.diagnostic(`${message.attachment!.ciphertextSize} B blob, ${faulty.cuts} connections cut, ${extra} B sent again`);
  });

  it("carries on with an upload after the app restarts, from where the server got to", async (t) => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const directory = await mkdtemp(path.join(scratch, "alice-"));
    const store = () => new FileStore(path.join(directory, "state.json"));
    const files = new DirectoryMediaFiles(path.join(directory, "media"));
    const slow = await proxy();
    slow.upRate = 256 * 1024;
    const bob = await started(bobId);
    const file = randomBytes(1024 * 1024);

    let alice = await started(aliceId, { store: store(), files, mediaUrl: slow.url });
    const progress: number[] = [];
    alice.on("transfer", ({ done }) => progress.push(done));
    await alice.sendFile({ peer: bobId.accountId }, bytesSource(file), { fileName: "backup.tar" });
    await until(() => progress.some((done) => done >= 300_000), "a third of the upload is done");
    await alice.stop(); // quits mid-upload
    const stoppedAt = Math.max(...progress);
    const received = h.server.media.stats.bytesReceived;

    slow.upRate = null;
    alice = await started(aliceId, { store: store(), files, mediaUrl: slow.url });
    const resumed: number[] = [];
    alice.on("transfer", ({ done }) => resumed.push(done));
    const conversationId = alice.conversationId(bobId.accountId);
    await until(() => Boolean(fileIn(bob, conversationId)()), "bob has the file message");
    assert.ok(resumed[0] >= stoppedAt, `the restarted client began at ${resumed[0]}, not 0 (the server had ${stoppedAt})`);
    const ciphertextSize = fileIn(bob, conversationId)()!.attachment!.ciphertextSize;
    assert.ok(h.server.media.stats.bytesReceived - received <= ciphertextSize - stoppedAt + CHUNK, "only the rest was sent");
    t.diagnostic(`stopped at ${stoppedAt} of ${ciphertextSize} B; the restarted client resumed at ${resumed[0]} B`);
    assert.ok((await download(bob, fileIn(bob, conversationId)()!)).equals(file));
    assert.equal(await files.size(`up-${fileIn(bob, conversationId)()!.msgId}`), null, "the encrypted copy is cleaned up");
  });

  it("doesn't hold chat up behind a slow upload: blobs never use the real-time connection", async (t) => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const slow = await proxy();
    slow.upRate = 200 * 1024; // about 5 seconds for this file
    const alice = await started(aliceId, { mediaUrl: slow.url });
    const bob = await started(bobId);
    const conversationId = alice.conversationId(bobId.accountId);

    await alice.sendFile({ peer: bobId.accountId }, bytesSource(randomBytes(1024 * 1024)), { fileName: "video.mp4" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const sentAt = Date.now();
    await alice.sendText(bobId.accountId, "sent after the video");
    await until(() => bob.messages(conversationId).some((m) => m.text === "sent after the video"), "the text arrives");
    const latency = Date.now() - sentAt;
    assert.equal(alice.uploadsPending, 1, "the video is still uploading");
    assert.ok(latency < 2_000, `the text took ${latency} ms`);
    t.diagnostic(`a text sent during a 200 KiB/s upload arrived in ${latency} ms`);

    await until(() => Boolean(fileIn(bob, conversationId)()), "the video arrives", 30_000);
    const order = bob.messages(conversationId).map((m) => (m.attachment ? "video" : m.text));
    assert.deepEqual(order, ["sent after the video", "video"]);
  });

  it("uploads a group's file once, and every member downloads the same blob", async () => {
    const [aliceId, bobId, carolId] = [await register("alice"), await register("bob"), await register("carol")];
    const alice = await started(aliceId);
    const bob = await started(bobId);
    const carol = await started(carolId);
    const groupId = await alice.createGroup("trip", [bobId.accountId, carolId.accountId]);
    await until(() => Boolean(bob.conversation(groupId) && carol.conversation(groupId)), "everyone knows the group");
    const completed = h.server.media.stats.completed;
    const file = randomBytes(200_000);

    await alice.sendFile({ conversationId: groupId }, bytesSource(file), { fileName: "map.png", contentType: "image/png", caption: "route" });
    await until(() => Boolean(fileIn(bob, groupId)() && fileIn(carol, groupId)()), "both have it");
    assert.equal(h.server.media.stats.completed - completed, 1, "one upload");
    assert.equal(fileIn(bob, groupId)()!.attachment!.mediaId, fileIn(carol, groupId)()!.attachment!.mediaId);
    assert.ok((await download(bob, fileIn(bob, groupId)()!)).equals(file));
    assert.ok((await download(carol, fileIn(carol, groupId)()!)).equals(file));
  });

  it("gives two overlapping downloads of one file each the whole file (they'd share a partial copy, so they take turns)", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const alice = await started(aliceId);
    const bob = await started(bobId);
    const file = randomBytes(300_000);
    await alice.sendFile({ peer: bobId.accountId }, bytesSource(file), { fileName: "slides.pdf" });
    const conversationId = alice.conversationId(bobId.accountId);
    await until(() => Boolean(fileIn(bob, conversationId)()), "bob has the file message");
    const message = fileIn(bob, conversationId)()!;
    // The second starts while the first is part-way through (one ranged chunk in, of five).
    const partWay = bob.once("transfer", ({ msgId, direction, done, total }) => msgId === message.msgId && direction === "down" && done > 0 && done < total);
    const firstDownload = download(bob, message);
    await partWay;
    const [first, second] = await Promise.all([firstDownload, download(bob, message)]);
    assert.ok(first.equals(file));
    assert.ok(second.equals(file));
  });

  it("refuses a blob that was changed on the server, before decrypting a byte of it", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const alice = await started(aliceId);
    const bob = await started(bobId);
    await alice.sendFile({ peer: bobId.accountId }, bytesSource(Buffer.alloc(100_000, 7)), { fileName: "contract.pdf" });
    const conversationId = alice.conversationId(bobId.accountId);
    await until(() => Boolean(fileIn(bob, conversationId)()), "bob has the file message");
    const message = fileIn(bob, conversationId)()!;

    const blobPath = h.server.media.blobs.path(Buffer.from(message.attachment!.mediaId!, "hex"));
    const blob = await readFile(blobPath);
    blob[50_000] ^= 1;
    await writeFile(blobPath, blob);

    const written: Uint8Array[] = [];
    await assert.rejects(
      bob.downloadAttachment(conversationId, message.msgId, async (chunk) => void written.push(chunk)),
      (error) => error instanceof MediaFailure && error.code === "CORRUPT",
    );
    assert.equal(written.length, 0);
    assert.notEqual(fileIn(bob, conversationId)()!.attachment!.downloaded, true);
  });

  it("marks a file the media service won't take as not sent", async () => {
    const [aliceId, bobId] = [await register("alice"), await register("bob")];
    const alice = await started(aliceId);
    const sent = await alice.sendFile({ peer: bobId.accountId }, bytesSource(new Uint8Array(5 * 1024 * 1024)), { fileName: "too-big.iso" });
    const conversationId = alice.conversationId(bobId.accountId);
    await until(() => alice.messages(conversationId).find((m) => m.msgId === sent.msgId)?.status === "failed", "the upload fails");
    assert.match(alice.messages(conversationId).find((m) => m.msgId === sent.msgId)!.error!, /at most/);
    assert.equal(alice.messages(conversationId).find((m) => m.msgId === sent.msgId)!.errorCode, "TOO_LARGE");
    assert.equal(alice.uploadsPending, 0);
  });

  it("gives up at once when the server is out of space, instead of retrying for days", async () => {
    const media = { dir: h.mediaDir, tokenSecret: Buffer.from(h.server.options.config.media.tokenSecret) };
    const full = await Harness.start({}, { mediaStorageBytes: 1_000, fresh: false, media });
    try {
      const [aliceId, bobId] = [await register("alice"), await register("bob")];
      const alice = await started(aliceId, { mediaUrl: full.baseUrl });
      const sent = await alice.sendFile({ peer: bobId.accountId }, bytesSource(new Uint8Array(50_000)), { fileName: "photo.jpg" });
      const conversationId = alice.conversationId(bobId.accountId);
      await until(() => alice.messages(conversationId).find((m) => m.msgId === sent.msgId)?.status === "failed", "the upload fails");
      assert.match(alice.messages(conversationId).find((m) => m.msgId === sent.msgId)!.error!, /no room/);
    } finally {
      await full.stop();
    }
  });
});
