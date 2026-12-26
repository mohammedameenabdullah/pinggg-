import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { FrameType } from "@network-chat/protocol";
import { TestDevice } from "../test-support/device.js";
import { Harness, needsDatabase } from "../test-support/harness.js";
import { parseRange } from "./service.js";
import { MediaTokens } from "./tokens.js";

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest();
const TUS = { "Tus-Resumable": "1.0.0" };
let names = 0;

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  /** The server said "100 Continue" (and the body was sent). */
  continued: boolean;
}

/** One HTTP request with Node's client, so headers like Expect and connection reuse are under the test's control. */
function request(
  h: Harness,
  method: string,
  path: string,
  options: { headers?: Record<string, string | number>; body?: Uint8Array; agent?: http.Agent; expectContinue?: boolean } = {},
): Promise<Reply> {
  const { body, expectContinue = false } = options;
  return new Promise((resolve, reject) => {
    let continued = false;
    const req = http.request(
      {
        host: "127.0.0.1",
        port: h.httpPort,
        method,
        path,
        agent: options.agent ?? false,
        headers: { ...options.headers, ...(body ? { "Content-Length": body.length } : {}), ...(expectContinue ? { Expect: "100-continue" } : {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          if (expectContinue && !continued) req.destroy(); // refused: the body is never sent
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks), continued });
        });
      },
    );
    req.on("error", reject);
    if (expectContinue) {
      req.on("continue", () => {
        continued = true;
        req.end(body);
      });
      req.flushHeaders();
    } else req.end(body);
  });
}

/** Sends a PATCH's headers and the first `sendBytes` of its body, then drops the connection. */
function interruptedPatch(h: Harness, path: string, headers: Record<string, string>, chunk: Buffer, sendBytes: number): Promise<void> {
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port: h.httpPort, method: "PATCH", path, agent: false, headers: { ...headers, "Content-Length": chunk.length } });
    req.on("error", () => {});
    req.write(chunk.subarray(0, sendBytes), () =>
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 50),
    );
  });
}

async function until(condition: () => boolean, what: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("media service (SPEC.md §5.9)", { skip: needsDatabase }, () => {
  let h: Harness;
  before(async () => (h = await Harness.start({ maxMediaBytes: 1024 * 1024, maxUploadsInProgress: 3, mediaIdleMs: 300 })));
  after(() => h.stop());

  /** A registered, connected device and a media token from MEDIA_TOKEN_GET. */
  async function uploader(): Promise<{ device: TestDevice; token: string; auth: Record<string, string> }> {
    const device = await TestDevice.register(h, `media${++names}`);
    const connection = await device.connect();
    const reply = await connection.request(FrameType.MEDIA_TOKEN_GET, {});
    assert.equal(reply.type, FrameType.MEDIA_TOKEN);
    assert.equal(reply.message.maxBytes, 1024n * 1024n);
    assert.ok(reply.message.expiresMs > BigInt(Date.now()));
    connection.close();
    return { device, token: reply.message.token, auth: { ...TUS, Authorization: `Bearer ${reply.message.token}` } };
  }

  async function create(auth: Record<string, string>, blob: Uint8Array, digest = sha256(blob)): Promise<string> {
    const reply = await request(h, "POST", "/v2/media", { headers: { ...auth, "Upload-Length": blob.length, "Upload-Metadata": `sha256 ${digest.toString("base64")}` } });
    assert.equal(reply.status, 201, reply.body.toString());
    assert.match(reply.headers.location!, /^\/v2\/media\/[A-Za-z0-9_-]{22}$/);
    assert.ok(reply.headers["upload-expires"]);
    return reply.headers.location!;
  }

  const patch = (auth: Record<string, string>, location: string, offset: number, chunk: Uint8Array, extra: Record<string, string> = {}, agent?: http.Agent) =>
    request(h, "PATCH", location, { headers: { ...auth, "Upload-Offset": offset, "Content-Type": "application/offset+octet-stream", ...extra }, body: chunk, agent });

  const offsetOf = async (auth: Record<string, string>, location: string) => {
    const reply = await request(h, "HEAD", location, { headers: auth });
    assert.equal(reply.status, 200);
    assert.equal(reply.headers["cache-control"], "no-store");
    return Number(reply.headers["upload-offset"]);
  };

  it("hands out upload credentials on the real-time channel and refuses requests without them", async () => {
    const options = await request(h, "OPTIONS", "/v2/media");
    assert.equal(options.status, 204);
    assert.equal(options.headers["tus-version"], "1.0.0");
    assert.equal(options.headers["tus-extension"], "creation,expiration,checksum,termination");
    assert.equal(options.headers["tus-max-size"], String(1024 * 1024));

    const { auth } = await uploader();
    const headers = { "Upload-Length": 10, "Upload-Metadata": `sha256 ${sha256(Buffer.alloc(10)).toString("base64")}` };
    assert.equal((await request(h, "POST", "/v2/media", { headers: { ...TUS, ...headers } })).status, 401);
    const forged = new MediaTokens(randomBytes(32), 60_000).issue({ accountId: 1n, deviceId: 1 }).token;
    const refused = await request(h, "POST", "/v2/media", { headers: { ...TUS, ...headers, Authorization: `Bearer ${forged}` } });
    assert.equal(refused.status, 401);
    assert.match(refused.headers["www-authenticate"]!, /^Bearer/);
    assert.equal((await request(h, "POST", "/v2/media", { headers: { Authorization: auth.Authorization, ...headers } })).status, 412, "tus version required");
    assert.equal((await request(h, "POST", "/v2/media", { headers: { ...auth, "Upload-Length": 10 } })).status, 400, "the blob's digest is required");
    assert.equal((await request(h, "POST", "/v2/media", { headers: { ...auth, ...headers, "Upload-Length": 1024 * 1024 + 1 } })).status, 413);
  });

  it("checks tokens: forged, expired, and well-formed ones", () => {
    let now = 1_000_000;
    const tokens = new MediaTokens(randomBytes(32), 60_000, () => now);
    const { token } = tokens.issue({ accountId: 42n, deviceId: 3 });
    assert.deepEqual(tokens.verify(token), { accountId: 42n, deviceId: 3 });
    const tampered = Buffer.from(token, "base64url");
    tampered[4] ^= 1; // another account
    assert.equal(tokens.verify(tampered.toString("base64url")), null);
    assert.equal(tokens.verify(token + "A"), null);
    now += 60_000;
    assert.equal(tokens.verify(token), null, "expired");
  });

  it("resumes a chunked upload after a wrong offset, a corrupt chunk, and a dropped connection, then serves the blob", async () => {
    const { auth } = await uploader();
    const blob = randomBytes(200_000);
    const location = await create(auth, blob);
    const first = blob.subarray(0, 65_536);

    let reply = await patch(auth, location, 0, first, { "Upload-Checksum": `sha256 ${sha256(first).toString("base64")}` });
    assert.equal(reply.status, 204);
    assert.equal(reply.headers["upload-offset"], "65536");

    reply = await patch(auth, location, 0, first);
    assert.equal(reply.status, 409, "a chunk that doesn't start where the server's copy ends");
    assert.equal(reply.headers["upload-offset"], "65536");

    const second = blob.subarray(65_536, 131_072);
    reply = await patch(auth, location, 65_536, second, { "Upload-Checksum": `sha256 ${sha256(first).toString("base64")}` });
    assert.equal(reply.status, 460, "checksum mismatch");
    assert.equal(await offsetOf(auth, location), 65_536, "the corrupt chunk was dropped");

    // The connection drops 30,000 bytes into a chunk: those bytes are kept.
    const interruptions = h.server.media.stats.interrupted;
    await interruptedPatch(h, location, { ...auth, "Upload-Offset": "65536", "Content-Type": "application/offset+octet-stream" }, Buffer.from(second), 30_000);
    await until(() => h.server.media.stats.interrupted > interruptions, "the server to notice the dropped connection");
    const resumeAt = await offsetOf(auth, location);
    assert.ok(resumeAt > 65_536 && resumeAt <= 95_536, `resumes after the bytes that arrived (offset ${resumeAt})`);

    reply = await patch(auth, location, resumeAt, blob.subarray(resumeAt));
    assert.equal(reply.status, 204, reply.body.toString());
    assert.equal(reply.headers["upload-offset"], String(blob.length));

    // Downloads: no token needed; the id is the capability.
    const etag = `"${sha256(blob).toString("base64url")}"`;
    const full = await request(h, "GET", location);
    assert.equal(full.status, 200);
    assert.ok(full.body.equals(blob));
    assert.equal(full.headers.etag, etag);
    assert.equal(full.headers["accept-ranges"], "bytes");
    assert.match(full.headers["cache-control"]!, /^public, max-age=\d+, immutable$/);

    const head = await request(h, "HEAD", location);
    assert.equal(head.status, 200);
    assert.equal(head.headers["content-length"], String(blob.length));
    assert.equal(head.body.length, 0);

    const part = await request(h, "GET", location, { headers: { Range: "bytes=100-199" } });
    assert.equal(part.status, 206);
    assert.equal(part.headers["content-range"], `bytes 100-199/${blob.length}`);
    assert.ok(part.body.equals(blob.subarray(100, 200)));

    const tail = await request(h, "GET", location, { headers: { Range: "bytes=-10" } });
    assert.equal(tail.status, 206);
    assert.ok(tail.body.equals(blob.subarray(-10)));

    const rest = await request(h, "GET", location, { headers: { Range: "bytes=199990-", "If-Range": etag } });
    assert.equal(rest.status, 206, "If-Range matches: only the missing part");
    assert.ok(rest.body.equals(blob.subarray(199_990)));

    assert.equal((await request(h, "GET", location, { headers: { Range: "bytes=0-9", "If-Range": '"something else"' } })).status, 200, "If-Range differs: everything");
    assert.equal((await request(h, "GET", location, { headers: { Range: "bytes=0-1,5-6" } })).status, 200, "several ranges: everything");
    const beyond = await request(h, "GET", location, { headers: { Range: `bytes=${blob.length}-` } });
    assert.equal(beyond.status, 416);
    assert.equal(beyond.headers["content-range"], `bytes */${blob.length}`);
    assert.equal((await request(h, "GET", location, { headers: { "If-None-Match": etag } })).status, 304);

    // tus HEAD on a finished upload reports it complete.
    assert.equal(await offsetOf(auth, location), blob.length);
  });

  it("refuses a chunk before its body is sent when the client asks with Expect: 100-continue", async () => {
    const { auth } = await uploader();
    const blob = randomBytes(100_000);
    const location = await create(auth, blob);
    const received = h.server.media.stats.bytesReceived;

    const refused = await request(h, "PATCH", location, {
      headers: { ...auth, "Upload-Offset": 5_000, "Content-Type": "application/offset+octet-stream" },
      body: blob.subarray(5_000),
      expectContinue: true,
    });
    assert.equal(refused.status, 409);
    assert.equal(refused.continued, false, "no 100 Continue");
    assert.equal(refused.headers.connection, "close", "the unsent body can't stay on the connection");
    assert.equal(h.server.media.stats.bytesReceived, received, "not one byte of the body was sent");
    assert.ok(h.server.media.stats.refusedBeforeBody >= 1);

    const accepted = await request(h, "PATCH", location, {
      headers: { ...auth, "Upload-Offset": 0, "Content-Type": "application/offset+octet-stream" },
      body: blob,
      expectContinue: true,
    });
    assert.equal(accepted.status, 204);
    assert.equal(accepted.continued, true);
    assert.equal(h.server.media.stats.bytesReceived, received + blob.length);
  });

  it("keeps the bytes of a chunk that stalls, and cuts the connection off", async () => {
    const { auth } = await uploader();
    const blob = randomBytes(50_000);
    const location = await create(auth, blob);
    const interruptions = h.server.media.stats.interrupted;
    // Headers promise 50,000 bytes; 20,000 arrive, then nothing: the 300 ms idle timeout ends it.
    const req = http.request({
      host: "127.0.0.1",
      port: h.httpPort,
      method: "PATCH",
      path: location,
      agent: false,
      headers: { ...auth, "Upload-Offset": 0, "Content-Type": "application/offset+octet-stream", "Content-Length": blob.length },
    });
    const closed = new Promise<void>((resolve) => req.on("error", () => resolve()).on("close", () => resolve()));
    req.write(blob.subarray(0, 20_000));
    await until(() => h.server.media.stats.interrupted > interruptions, "the idle timeout");
    await closed;
    assert.equal(await offsetOf(auth, location), 20_000);
  });

  it("deletes a blob that doesn't match the digest declared for it", async () => {
    const { auth } = await uploader();
    const blob = randomBytes(10_000);
    const location = await create(auth, blob, sha256(Buffer.from("something else")));
    const reply = await patch(auth, location, 0, blob);
    assert.equal(reply.status, 460);
    assert.equal(JSON.parse(reply.body.toString()).error.code, "DIGEST_MISMATCH");
    assert.equal((await request(h, "HEAD", location, { headers: auth })).status, 404);
    assert.equal((await request(h, "GET", location)).status, 404);
  });

  it("keeps uploads private to their device until finished, and enforces the limits", async () => {
    const alice = await uploader();
    const bob = await uploader();
    const blob = randomBytes(1_000);
    const location = await create(alice.auth, blob);

    assert.equal((await request(h, "GET", location)).status, 404, "an unfinished upload can't be downloaded");
    assert.equal((await request(h, "HEAD", location, { headers: bob.auth })).status, 404, "nor seen by another device");
    assert.equal((await patch(bob.auth, location, 0, blob)).status, 404);
    assert.equal((await patch(alice.auth, location, 0, Buffer.concat([blob, Buffer.alloc(1)]))).status, 413, "past Upload-Length");

    // At most 3 unfinished uploads per device (this harness's limit); cancelling one frees a place.
    await create(alice.auth, blob);
    await create(alice.auth, blob);
    const fourth = await request(h, "POST", "/v2/media", { headers: { ...alice.auth, "Upload-Length": 1_000, "Upload-Metadata": `sha256 ${sha256(blob).toString("base64")}` } });
    assert.equal(fourth.status, 429);
    assert.equal((await request(h, "DELETE", location, { headers: alice.auth })).status, 204);
    assert.equal((await request(h, "HEAD", location, { headers: alice.auth })).status, 404);
    await create(alice.auth, blob);

    // A token outlives its device's revocation, but can't start uploads after it.
    await h.query("UPDATE devices SET revoked_at = NOW() WHERE account_id = $1", [bob.device.accountId.toString()]);
    const revoked = await request(h, "POST", "/v2/media", { headers: { ...bob.auth, "Upload-Length": 1_000, "Upload-Metadata": `sha256 ${sha256(blob).toString("base64")}` } });
    assert.equal(revoked.status, 403);
  });

  it("reuses one keep-alive connection for a whole chunked upload", async () => {
    const { auth } = await uploader();
    const blob = randomBytes(64 * 1024);
    const location = await create(auth, blob);
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const before = h.server.httpConnections;
    for (let offset = 0; offset < blob.length; offset += 4_096) {
      const reply = await patch(auth, location, offset, blob.subarray(offset, offset + 4_096), {}, agent);
      assert.equal(reply.status, 204);
    }
    agent.destroy();
    assert.equal(h.server.httpConnections - before, 1, "16 chunks, 1 TCP connection");
  });

  it("deletes expired uploads and blobs with their files", async () => {
    const { auth } = await uploader();
    const blob = randomBytes(2_000);
    const location = await create(auth, blob);
    assert.equal((await patch(auth, location, 0, blob)).status, 204);
    const id = Buffer.from(location.split("/").pop()!, "base64url");
    const file = h.server.media.blobs.path(id);
    assert.ok(existsSync(file));
    await h.query("UPDATE media_uploads SET expires_at = NOW() - INTERVAL '1 second' WHERE id = $1", [id]);
    await h.server.maintain();
    assert.equal(existsSync(file), false);
    assert.equal((await request(h, "GET", location)).status, 404);
  });

  it("parses byte ranges the way RFC 9110 describes", () => {
    assert.deepEqual(parseRange("bytes=0-0", 10), { start: 0, end: 0 });
    assert.deepEqual(parseRange("bytes=5-", 10), { start: 5, end: 9 });
    assert.deepEqual(parseRange("bytes=5-100", 10), { start: 5, end: 9 }, "an end past the blob is clamped");
    assert.deepEqual(parseRange("bytes=-3", 10), { start: 7, end: 9 });
    assert.deepEqual(parseRange("bytes=-30", 10), { start: 0, end: 9 });
    assert.equal(parseRange("bytes=10-", 10), "unsatisfiable");
    assert.equal(parseRange("bytes=-0", 10), "unsatisfiable");
    assert.equal(parseRange("bytes=5-1", 10), null, "invalid: ignored");
    assert.equal(parseRange("items=0-1", 10), null);
    assert.equal(parseRange(undefined, 10), null);
  });
});

describe("media storage limits", { skip: needsDatabase }, () => {
  const auth = async (h: Harness, name: string) => {
    const connection = await (await TestDevice.register(h, name)).connect();
    const reply = await connection.request(FrameType.MEDIA_TOKEN_GET, {});
    assert.equal(reply.type, FrameType.MEDIA_TOKEN);
    connection.close();
    return { ...TUS, Authorization: `Bearer ${reply.message.token}` };
  };
  const create = (h: Harness, headers: Record<string, string>, blob: Uint8Array) =>
    request(h, "POST", "/v2/media", { headers: { ...headers, "Upload-Length": blob.length, "Upload-Metadata": `sha256 ${sha256(blob).toString("base64")}` } });
  const patch = (h: Harness, headers: Record<string, string>, location: string, chunk: Uint8Array) =>
    request(h, "PATCH", location, { headers: { ...headers, "Upload-Offset": 0, "Content-Type": "application/offset+octet-stream" }, body: chunk });
  const code = (reply: Reply) => (JSON.parse(reply.body.toString()) as { error: { code: string } }).error.code;

  it("refuses an upload that wouldn't fit, counting unfinished ones in full, until old ones expire", async () => {
    const h = await Harness.start({}, { mediaStorageBytes: 10_000 });
    try {
      const headers = await auth(h, "storage1");
      assert.equal((await create(h, headers, randomBytes(6_000))).status, 201);
      const refused = await create(h, headers, randomBytes(4_001));
      assert.equal(refused.status, 507);
      assert.equal(code(refused), "STORAGE_FULL");
      assert.equal((await create(h, headers, randomBytes(4_000))).status, 201, "exactly full is fine");
      await h.query("UPDATE media_uploads SET expires_at = NOW() - INTERVAL '1 second' WHERE length = 6000");
      await h.server.maintain();
      assert.equal((await create(h, headers, randomBytes(6_000))).status, 201);
    } finally {
      await h.stop();
    }
  });

  it("answers when the disk fills up mid-upload, keeping the upload usable", async () => {
    const h = await Harness.start();
    try {
      const headers = await auth(h, "storage2");
      const blob = randomBytes(200_000);
      const location = (await create(h, headers, blob)).headers.location!;
      const { blobs } = h.server.media;
      const open = blobs.openForWriting.bind(blobs);
      let written = 0;
      blobs.openForWriting = async (id) => {
        const file = await open(id);
        const write = file.write.bind(file) as (...args: unknown[]) => Promise<unknown>;
        file.write = (async (...args: unknown[]) => {
          if (written > 0) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
          written++;
          return write(...args);
        }) as unknown as typeof file.write;
        return file;
      };
      const refused = await patch(h, headers, location, blob);
      assert.equal(refused.status, 507);
      assert.equal(code(refused), "STORAGE_FULL");
      blobs.openForWriting = open;
      assert.equal((await request(h, "HEAD", location, { headers })).headers["upload-offset"], "0");
      assert.equal((await patch(h, headers, location, blob)).status, 204);
      assert.ok((await request(h, "GET", location)).body.equals(blob));
    } finally {
      await h.stop();
    }
  });
});
