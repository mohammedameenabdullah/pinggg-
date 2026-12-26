/**
 * The media service (SPEC.md §5.9): encrypted blobs over HTTPS, apart from
 * the real-time channel, so a 50 MB video never queues in front of chat
 * frames. The server only ever holds ciphertext; the key travels
 * inside an end-to-end encrypted message.
 *
 * **Uploads** follow the tus resumable upload protocol 1.0.0 (core, plus the
 * creation, expiration, checksum and termination extensions):
 *
 *   OPTIONS /v2/media                                                   → 204: versions, extensions, max size
 *   POST    /v2/media       Upload-Length, Upload-Metadata: sha256 <b64> → 201 Location: /v2/media/{id}
 *   HEAD    /v2/media/{id}  (with Tus-Resumable)                        → 200 Upload-Offset: bytes safely stored
 *   PATCH   /v2/media/{id}  Upload-Offset: n [Upload-Checksum] + bytes  → 204 Upload-Offset: n + bytes
 *   DELETE  /v2/media/{id}                                              → 204
 *
 * After a dropped connection the client asks HEAD where to go on from, so it
 * never resends a byte the server already stored. These requests need a media
 * token (`Authorization: Bearer`), issued by MEDIA_TOKEN on the real-time
 * channel. With `Expect: 100-continue` a chunk the server would refuse (wrong
 * offset, expired token) is refused before its body is sent.
 *
 * **Downloads** are plain HTTP with byte ranges (RFC 9110 §14), so they
 * resume too:
 *
 *   GET/HEAD /v2/media/{id}  [Range: bytes=a-b] [If-Range | If-None-Match: <etag>] → 200 | 206 | 304 | 416
 *
 * Downloads need no token: the 128-bit random id is the capability, and the
 * bytes are ciphertext. Not asking who downloads also means the server can't
 * link a download to an account (Signal's attachment CDN works the same way).
 * A blob never changes, so responses can be cached for its whole lifetime.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { isUnavailable } from "@network-chat/db";
import type { FrameType, PayloadInit } from "@network-chat/protocol";
import type { Limits, MediaConfig } from "../config.js";
import { expectsContinue, hasBody, HttpError, json } from "../http/common.js";
import { KeyedLimiter } from "../lib/rateLimit.js";
import type { DeviceAddress, Store, UploadRecord } from "../store.js";
import { DiskBlobStore } from "./blobStore.js";
import { MediaTokens } from "./tokens.js";

export const MEDIA_PATH = "/v2/media";
const TUS_VERSION = "1.0.0";
const TUS = { "Tus-Resumable": TUS_VERSION };
const OCTETS = "application/offset+octet-stream";

const hex = (id: Uint8Array) => Buffer.from(id).toString("hex");
const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

/** Counters, for tests and for watching the service work. */
export interface MediaStats {
  requests: number;
  /** Upload bytes written to the blob store (a resent byte counts twice). */
  bytesReceived: number;
  /** PATCH requests that stored their whole chunk. */
  chunks: number;
  /** PATCH requests cut off mid-chunk, whose partial bytes were kept. */
  interrupted: number;
  completed: number;
  /** Requests refused before the client sent their body, thanks to Expect: 100-continue. */
  refusedBeforeBody: number;
  /** Download bytes handed to the network. */
  bytesSent: number;
}

export class MediaService {
  readonly blobs: DiskBlobStore;
  readonly tokens: MediaTokens;
  readonly stats: MediaStats = { requests: 0, bytesReceived: 0, chunks: 0, interrupted: 0, completed: 0, refusedBeforeBody: 0, bytesSent: 0 };
  private readonly limiter: KeyedLimiter;
  /** Uploads with a PATCH running: one writer per upload. */
  private readonly writing = new Set<string>();
  /** Requests that were told "100 Continue". */
  private readonly continued = new WeakSet<IncomingMessage>();

  constructor(
    private readonly store: Store,
    private readonly limits: Limits,
    private readonly config: MediaConfig,
    /** Who sent a request, for the per-address limit (requestAddress). */
    private readonly addressOf: (req: IncomingMessage) => string,
    private readonly log: (message: string) => void,
  ) {
    this.blobs = new DiskBlobStore(config.dir);
    this.tokens = new MediaTokens(config.tokenSecret, limits.mediaTokenTtlMs);
    this.limiter = new KeyedLimiter(limits.rates.mediaPerIp);
  }

  init(): Promise<void> {
    return this.blobs.init();
  }

  static handles(path: string): boolean {
    return path === MEDIA_PATH || path.startsWith(`${MEDIA_PATH}/`);
  }

  /** The MEDIA_TOKEN answer for an authenticated device. */
  token(address: DeviceAddress): PayloadInit<typeof FrameType.MEDIA_TOKEN> {
    const { token, expiresMs } = this.tokens.issue(address);
    return { token, expiresMs: BigInt(expiresMs), baseUrl: this.config.publicUrl, maxBytes: BigInt(this.limits.maxMediaBytes) };
  }

  /** Deletes expired uploads and blobs (from the server's periodic maintenance). */
  async expire(): Promise<number> {
    const expired = await this.store.expireMedia();
    for (const { id } of expired) await this.blobs.remove(id);
    return expired.length;
  }

  prune(): void {
    this.limiter.prune();
  }

  async handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    this.stats.requests++;
    const tus = req.headers["tus-resumable"] !== undefined;
    try {
      this.limitByAddress(req);
      if (path === MEDIA_PATH) {
        if (req.method === "OPTIONS") return this.options(res);
        if (req.method === "POST") return await this.create(req, res);
        throw new HttpError(405, "METHOD_NOT_ALLOWED", "use POST to start an upload", { Allow: "OPTIONS, POST" });
      }
      const id = Buffer.from(path.slice(MEDIA_PATH.length + 1), "base64url");
      if (id.length !== 16 || b64url(id) !== path.slice(MEDIA_PATH.length + 1)) throw new HttpError(404, "NOT_FOUND", "no such blob");
      switch (req.method) {
        case "PATCH":
          return await this.append(req, res, id);
        case "HEAD":
          return tus ? await this.offset(req, res, id) : await this.download(req, res, id, true);
        case "GET":
          return await this.download(req, res, id, false);
        case "DELETE":
          return await this.terminate(req, res, id);
        case "OPTIONS":
          return this.options(res);
        default:
          throw new HttpError(405, "METHOD_NOT_ALLOWED", "not a method for blobs", { Allow: "GET, HEAD, PATCH, DELETE, OPTIONS" });
      }
    } catch (error) {
      if (res.headersSent) return void res.destroy();
      // A body still on its way (or still waiting for "100 Continue") can't be
      // left on a connection that will carry the next request: close it.
      const unread = hasBody(req) && !req.complete;
      if (unread && expectsContinue(req) && !this.continued.has(req)) this.stats.refusedBeforeBody++;
      const headers = { ...(tus ? TUS : {}), ...(unread ? { Connection: "close" } : {}) };
      if (error instanceof HttpError) return json(res, error.status, { error: { code: error.code, message: error.message } }, { ...headers, ...error.headers });
      if (isUnavailable(error)) return json(res, 503, { error: { code: "UNAVAILABLE", message: "the database is unavailable" } }, { ...headers, "Retry-After": "1" });
      this.log(`[media] ${req.method} ${path} failed: ${(error as Error).stack ?? error}`);
      json(res, 500, { error: { code: "INTERNAL", message: "internal error" } }, headers);
    }
  }

  // ---- Uploads (tus 1.0.0) --------------------------------------------------------------

  private options(res: ServerResponse): void {
    res.writeHead(204, {
      ...TUS,
      "Tus-Version": TUS_VERSION,
      "Tus-Extension": "creation,expiration,checksum,termination",
      "Tus-Max-Size": String(this.limits.maxMediaBytes),
      "Tus-Checksum-Algorithm": "sha256",
    });
    res.end();
  }

  private async create(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const address = this.authenticate(req);
    this.requireTus(req);
    if (hasBody(req)) throw new HttpError(400, "BAD_REQUEST", "send the bytes with PATCH (creation-with-upload isn't supported)");
    if (req.headers["upload-defer-length"] !== undefined) throw new HttpError(400, "BAD_REQUEST", "Upload-Length is required: deferred lengths aren't supported");
    const length = integerHeader(req, "upload-length");
    if (length > BigInt(this.limits.maxMediaBytes)) throw new HttpError(413, "TOO_LARGE", `blobs are at most ${this.limits.maxMediaBytes} bytes`);
    const sha256 = parseMetadata(req.headers["upload-metadata"]).get("sha256");
    if (sha256?.length !== 32) throw new HttpError(400, "BAD_METADATA", "Upload-Metadata must give sha256: the base64 SHA-256 of the whole blob");
    // The token outlives a revocation by up to an hour; starting an upload checks the device is still on its account.
    if (!(await this.store.signingKey(address))) throw new HttpError(403, "DEVICE_REVOKED", "this device is no longer on its account");

    if (this.config.maxTotalBytes !== null && (await this.store.storedMediaBytes()) + length > BigInt(this.config.maxTotalBytes)) throw storageFull();

    const id = randomBytes(16);
    await this.blobs.create(id);
    const expiresAt = new Date(Date.now() + this.limits.mediaUploadTtlMs);
    if (!(await this.store.createUpload({ id, ...address, length, sha256, expiresAt }, this.limits.maxUploadsInProgress))) {
      await this.blobs.remove(id);
      throw new HttpError(429, "TOO_MANY_UPLOADS", `finish or cancel an upload first (at most ${this.limits.maxUploadsInProgress} at a time)`);
    }
    res.writeHead(201, {
      ...TUS,
      Location: `${this.config.publicUrl}${MEDIA_PATH}/${b64url(id)}`,
      "Upload-Offset": "0",
      "Upload-Expires": expiresAt.toUTCString(),
      "Content-Length": 0,
      "Cache-Control": "no-store",
    });
    res.end();
  }

  /** HEAD with Tus-Resumable: how much of the upload the server has. */
  private async offset(req: IncomingMessage, res: ServerResponse, id: Uint8Array): Promise<void> {
    const address = this.authenticate(req);
    this.requireTus(req);
    let upload = await this.owned(id, address);
    // All bytes stored but not marked finished: the server stopped between the two. Finish now.
    if (upload.offset === upload.length && !upload.completedAt && !this.writing.has(hex(id))) upload = { ...upload, expiresAt: await this.finish(upload) };
    res.writeHead(200, {
      ...TUS,
      "Upload-Offset": String(upload.offset),
      "Upload-Length": String(upload.length),
      "Upload-Expires": upload.expiresAt.toUTCString(),
      "Cache-Control": "no-store",
    });
    res.end();
  }

  /** PATCH: the next bytes of an upload, starting exactly where the server's copy ends. */
  private async append(req: IncomingMessage, res: ServerResponse, id: Uint8Array): Promise<void> {
    const address = this.authenticate(req);
    this.requireTus(req);
    if ((req.headers["content-type"] ?? "").toLowerCase() !== OCTETS) throw new HttpError(415, "UNSUPPORTED_MEDIA_TYPE", `PATCH bodies are ${OCTETS}`);
    const offset = integerHeader(req, "upload-offset");
    const checksum = parseChecksum(req.headers["upload-checksum"]);
    const upload = await this.owned(id, address);
    if (offset !== upload.offset) {
      throw new HttpError(409, "OFFSET_MISMATCH", `the server has ${upload.offset} bytes of this upload; continue from there`, { "Upload-Offset": String(upload.offset) });
    }
    const declared = req.headers["content-length"] === undefined ? null : integerHeader(req, "content-length");
    if (declared !== null && offset + declared > upload.length) throw new HttpError(413, "PAST_END", "the chunk goes past Upload-Length");
    const key = hex(id);
    if (this.writing.has(key)) throw new HttpError(423, "LOCKED", "another PATCH to this upload is still running", { "Retry-After": "1" });

    this.writing.add(key);
    try {
      if (expectsContinue(req)) {
        this.continued.add(req);
        res.writeContinue(); // the checks passed: now the client may send the body
      }
      const received = await this.receive(req, id, offset, upload.length, checksum !== undefined);
      if (received.failed) {
        await this.blobs.truncate(id, offset);
        throw received.failed.code === "ENOSPC" ? storageFull() : received.failed;
      }
      if (received.tooLong) {
        await this.blobs.truncate(id, offset);
        throw new HttpError(413, "PAST_END", "the chunk goes past Upload-Length");
      }
      if (!received.complete) {
        // The connection dropped (or stalled) mid-chunk. Keep what arrived, so
        // the client goes on after it; unless the chunk came with a checksum,
        // which a partial chunk can't be checked against.
        this.stats.interrupted++;
        if (checksum || received.end === offset) await this.blobs.truncate(id, offset);
        else await this.store.advanceUpload(id, offset, received.end);
        return; // nobody is left to answer
      }
      if (checksum && !timingSafeEqual(received.digest!, checksum)) {
        await this.blobs.truncate(id, offset);
        throw new HttpError(460, "CHECKSUM_MISMATCH", "the chunk doesn't match Upload-Checksum; send it again");
      }
      if (received.end !== offset && !(await this.store.advanceUpload(id, offset, received.end))) {
        throw new HttpError(409, "OFFSET_MISMATCH", "the upload changed underneath this request");
      }
      const expiresAt = received.end === upload.length && !upload.completedAt ? await this.finish(upload) : upload.expiresAt;
      this.stats.chunks++;
      res.writeHead(204, { ...TUS, "Upload-Offset": String(received.end), "Upload-Expires": expiresAt.toUTCString(), "Cache-Control": "no-store" });
      res.end();
    } finally {
      this.writing.delete(key);
    }
  }

  /**
   * Streams a PATCH body into the blob at `offset`. TCP's flow control does the
   * pacing: while a write is in progress nothing more is read, so the
   * client's sends slow down to the disk's speed.
   */
  private async receive(req: IncomingMessage, id: Uint8Array, offset: bigint, length: bigint, hashing: boolean) {
    const file = await this.blobs.openForWriting(id);
    const hash = hashing ? createHash("sha256") : null;
    let position = offset;
    let tooLong = false;
    let failed: NodeJS.ErrnoException | null = null;
    let idle: NodeJS.Timeout | undefined;
    const arm = () => {
      clearTimeout(idle);
      idle = setTimeout(() => req.destroy(new Error("upload chunk stalled")), this.limits.mediaIdleMs);
    };
    try {
      arm();
      for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
        arm();
        if (position + BigInt(chunk.length) > length) {
          tooLong = true;
          break;
        }
        try {
          await file.write(chunk, 0, chunk.length, Number(position));
        } catch (error) {
          failed = error as NodeJS.ErrnoException; // ours (a full disk), not the client's connection
          break;
        }
        position += BigInt(chunk.length);
        hash?.update(chunk);
        this.stats.bytesReceived += chunk.length;
      }
    } catch {
      // The client went away mid-chunk: req.complete stays false.
    } finally {
      clearTimeout(idle);
      await file.sync(); // "stored" means on disk: the offset reported next must survive a crash
      await file.close();
    }
    return { end: position, complete: req.complete && !tooLong && !failed, tooLong, failed, digest: hash?.digest() };
  }

  /** All bytes are in: check the whole blob against the digest declared at creation, then make it downloadable. */
  private async finish(upload: UploadRecord): Promise<Date> {
    const digest = await this.blobs.digest(upload.id, upload.length);
    if (!timingSafeEqual(digest, upload.sha256)) {
      await this.store.deleteUpload(upload.id);
      await this.blobs.remove(upload.id);
      throw new HttpError(460, "DIGEST_MISMATCH", "the blob doesn't match the sha256 given when the upload was created; start again");
    }
    const expiresAt = new Date(Date.now() + this.limits.mediaTtlMs);
    await this.store.completeUpload(upload.id, expiresAt);
    this.stats.completed++;
    return expiresAt;
  }

  private async terminate(req: IncomingMessage, res: ServerResponse, id: Uint8Array): Promise<void> {
    const address = this.authenticate(req);
    this.requireTus(req);
    await this.owned(id, address);
    if (this.writing.has(hex(id))) throw new HttpError(423, "LOCKED", "a PATCH to this upload is still running", { "Retry-After": "1" });
    await this.store.deleteUpload(id);
    await this.blobs.remove(id);
    res.writeHead(204, TUS);
    res.end();
  }

  private authenticate(req: IncomingMessage): DeviceAddress {
    const match = /^Bearer ([A-Za-z0-9_-]+)$/.exec(req.headers.authorization ?? "");
    const address = match ? this.tokens.verify(match[1]) : null;
    if (!address) {
      throw new HttpError(401, "BAD_TOKEN", "a valid media token is required: MEDIA_TOKEN_GET on the real-time channel", { "WWW-Authenticate": 'Bearer realm="ncp-media"' });
    }
    return address;
  }

  private requireTus(req: IncomingMessage): void {
    if (req.headers["tus-resumable"] !== TUS_VERSION) throw new HttpError(412, "UNSUPPORTED_VERSION", `uploads speak tus ${TUS_VERSION}`, { "Tus-Version": TUS_VERSION });
  }

  /** The device's own upload. Anyone else's is "not found", so ids can't be probed. */
  private async owned(id: Uint8Array, address: DeviceAddress): Promise<UploadRecord> {
    const upload = await this.store.upload(id);
    if (!upload || upload.accountId !== address.accountId || upload.deviceId !== address.deviceId) throw new HttpError(404, "NOT_FOUND", "no such upload, or it expired");
    return upload;
  }

  private limitByAddress(req: IncomingMessage): void {
    const bucket = this.limiter.bucket(this.addressOf(req));
    if (!bucket.take()) throw new HttpError(429, "RATE_LIMITED", "too many media requests from this address", { "Retry-After": String(Math.max(1, Math.ceil(bucket.retryAfterMs() / 1000))) });
  }

  // ---- Downloads (RFC 9110 range requests) ------------------------------------------------

  private async download(req: IncomingMessage, res: ServerResponse, id: Uint8Array, head: boolean): Promise<void> {
    const blob = await this.store.upload(id);
    if (!blob?.completedAt) throw new HttpError(404, "NOT_FOUND", "no such blob, or it expired");
    const size = Number(blob.length);
    const etag = `"${b64url(blob.sha256)}"`; // the content's hash: a strong validator, since a blob never changes
    const maxAge = Math.max(0, Math.floor((blob.expiresAt.getTime() - Date.now()) / 1000));
    const headers = {
      ETag: etag,
      "Accept-Ranges": "bytes",
      "Cache-Control": `public, max-age=${maxAge}, immutable`,
      "Content-Type": "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
    };
    if (matchesEtag(req.headers["if-none-match"], etag)) {
      res.writeHead(304, headers);
      return void res.end();
    }
    let range = parseRange(req.headers.range, size);
    // If-Range: the client's partial copy is of another version, so a range of this one would corrupt it. Send it all.
    if (range && req.headers["if-range"] !== undefined && req.headers["if-range"] !== etag) range = null;
    if (range === "unsatisfiable") {
      res.writeHead(416, { ...headers, "Content-Range": `bytes */${size}`, "Content-Length": 0 });
      return void res.end();
    }
    const start = range?.start ?? 0;
    const end = range?.end ?? size - 1;
    res.writeHead(range ? 206 : 200, {
      ...headers,
      "Content-Length": size === 0 ? 0 : end - start + 1,
      ...(range ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
    });
    if (head || size === 0) return void res.end();
    // pipeline() honours backpressure: when the client reads slowly, TCP's
    // window fills, the socket stops draining, and the file stops being read.
    const stream = createReadStream(this.blobs.path(id), { start, end });
    stream.on("data", (chunk) => (this.stats.bytesSent += chunk.length));
    await pipeline(stream, res).catch(() => res.destroy()); // the client went away: nothing to clean up
  }
}

const storageFull = () => new HttpError(507, "STORAGE_FULL", "the server has no room for more files right now; older ones expire after 30 days");

// ---- Header parsing ----------------------------------------------------------------------

function integerHeader(req: IncomingMessage, name: string): bigint {
  const value = req.headers[name];
  if (typeof value !== "string" || !/^\d{1,15}$/.test(value)) throw new HttpError(400, "BAD_REQUEST", `${name} must be a non-negative integer`);
  return BigInt(value);
}

/** tus Upload-Metadata: `key base64value,key base64value` (values may be omitted). */
export function parseMetadata(header: string | string[] | undefined): Map<string, Buffer> {
  const pairs = new Map<string, Buffer>();
  if (typeof header !== "string") return pairs;
  for (const pair of header.split(",")) {
    const [key, value = ""] = pair.trim().split(" ");
    if (key) pairs.set(key, Buffer.from(value, "base64"));
  }
  return pairs;
}

/** tus Upload-Checksum: `sha256 <base64>`. */
function parseChecksum(header: string | string[] | undefined): Buffer | undefined {
  if (header === undefined) return undefined;
  const [algorithm, value = ""] = String(header).trim().split(" ");
  if (algorithm !== "sha256") throw new HttpError(400, "UNSUPPORTED_CHECKSUM", "Upload-Checksum must use sha256");
  const digest = Buffer.from(value, "base64");
  if (digest.length !== 32) throw new HttpError(400, "BAD_REQUEST", "Upload-Checksum's value must be a base64 SHA-256");
  return digest;
}

/**
 * One byte range (RFC 9110 §14.1.2): `bytes=a-b`, `bytes=a-`, or `bytes=-n`
 * (the last n bytes). "unsatisfiable" when it starts past the end; null when
 * the header should be ignored and the whole blob sent (several ranges, or
 * one that doesn't parse), which the RFC allows.
 */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | "unsatisfiable" | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return null;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (suffix === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  if (match[2] !== "" && Number(match[2]) < start) return null;
  if (start >= size) return "unsatisfiable";
  return { start, end: match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1) };
}

/** If-None-Match: `*`, or a list of (possibly weak) validators. */
function matchesEtag(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  return header.split(",").some((tag) => {
    const value = tag.trim();
    return value === "*" || value.replace(/^W\//, "") === etag;
  });
}
