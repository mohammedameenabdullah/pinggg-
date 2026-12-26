/**
 * Moving media blobs over HTTPS (SPEC.md §5.9), apart from the real-time
 * connection: tus resumable uploads, and downloads in byte ranges that resume
 * where they stopped. Portable: it needs only an HttpClient (fetch in
 * browsers; node:http in Node, which adds keep-alive and Expect:
 * 100-continue) and somewhere to keep partial blobs (MediaFiles).
 *
 * Both directions move a blob in chunks (1 MiB by default), each its own HTTP
 * request on a reused connection. A failure costs at most the chunk in flight:
 * the uploader asks the server (HEAD) how much it stored and goes on from
 * there; the downloader asks for the range after the bytes it already has.
 */
import { Backoff, DEFAULT_BACKOFF, type BackoffOptions } from "./backoff.js";
import { digestOf } from "./crypto/media.js";
import { sha256 } from "./crypto/primitives.js";

export interface HttpRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: Uint8Array;
  /** Send the headers, and the body only once the server answers "100 Continue" (where the HTTP client can). */
  expectContinue?: boolean;
  signal?: AbortSignal;
}

export interface HttpResponse {
  status: number;
  /** Lower-case names. */
  headers: Record<string, string>;
  body: Uint8Array;
}

export type HttpClient = (request: HttpRequest) => Promise<HttpResponse>;

/** An HttpClient on fetch (browsers, or Node against a server whose certificate it already trusts). */
export function fetchHttp(fetchImpl: typeof fetch = fetch): HttpClient {
  return async ({ method, url, headers, body, signal }) => {
    const response = await fetchImpl(url, { method, headers, body: body as BodyInit | undefined, signal });
    const out: Record<string, string> = {};
    response.headers.forEach((value, key) => (out[key.toLowerCase()] = value));
    return { status: response.status, headers: out, body: new Uint8Array(await response.arrayBuffer()) };
  };
}

/**
 * Where partial blobs wait: encrypted copies of files being uploaded, and
 * downloads in progress. A real client keeps them on disk, so a transfer
 * survives a restart and resumes.
 */
export interface MediaFiles {
  /** Bytes stored under `name`, or null if there's no such file. */
  size(name: string): Promise<number | null>;
  read(name: string, offset: number, length: number): Promise<Uint8Array>;
  append(name: string, data: Uint8Array): Promise<void>;
  remove(name: string): Promise<void>;
}

export class MemoryMediaFiles implements MediaFiles {
  readonly files = new Map<string, Uint8Array[]>();

  async size(name: string): Promise<number | null> {
    const parts = this.files.get(name);
    return parts ? parts.reduce((total, part) => total + part.length, 0) : null;
  }

  async read(name: string, offset: number, length: number): Promise<Uint8Array> {
    const whole = concat(this.files.get(name) ?? []);
    this.files.set(name, [whole]);
    return whole.slice(offset, offset + length);
  }

  async append(name: string, data: Uint8Array): Promise<void> {
    const parts = this.files.get(name) ?? [];
    parts.push(data.slice());
    this.files.set(name, parts);
  }

  async remove(name: string): Promise<void> {
    this.files.delete(name);
  }
}

/** A transfer that trying again won't fix: too large, a revoked device, a blob gone from the server, a corrupt download. */
export class MediaFailure extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "MediaFailure";
  }
}

/** A response that a later attempt may not get: a dropped connection, 5xx, 429, 423. */
class Retry extends Error {
  constructor(
    message: string,
    readonly afterMs = 0,
    readonly refreshToken = false,
  ) {
    super(message);
  }
}

export interface TransferOptions {
  http: HttpClient;
  chunkBytes?: number;
  backoff?: BackoffOptions;
  /** Aborting stops the transfer (between chunks, or mid-request where the HTTP client supports it). */
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
  log?: (message: string) => void;
}

export const DEFAULT_CHUNK_BYTES = 1024 * 1024;
const TUS = { "Tus-Resumable": "1.0.0" };
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const base64url = (bytes: Uint8Array) => base64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function fromBase64url(value: string): Uint8Array {
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/** The URL a blob is downloaded from. */
export const mediaUrl = (baseUrl: string, mediaId: Uint8Array) => `${baseUrl.replace(/\/+$/, "")}/v2/media/${base64url(mediaId)}`;

/** The error message a media service put in its JSON body, if any. */
function reason(response: HttpResponse): { code: string; message: string } {
  try {
    const { error } = JSON.parse(new TextDecoder().decode(response.body)) as { error: { code: string; message: string } };
    if (error?.code) return error;
  } catch {
    // not JSON
  }
  return { code: `HTTP_${response.status}`, message: `the media service answered ${response.status}` };
}

/** Sorts a failed response into "try again" (Retry) or "give up" (MediaFailure). */
function classify(response: HttpResponse): Error {
  const { code, message } = reason(response);
  const afterMs = Number(response.headers["retry-after"] ?? 0) * 1000;
  if (response.status === 401) return new Retry(message, 0, true);
  if (response.status === 507) return new MediaFailure(message, code); // full: space comes back in days, not seconds
  if (response.status === 423 || response.status === 429 || response.status >= 500) return new Retry(message, afterMs);
  return new MediaFailure(message, code);
}

async function withRetries<T>(options: TransferOptions, attempt: (refreshToken: boolean) => Promise<T>): Promise<T> {
  const backoff = new Backoff(options.backoff ?? DEFAULT_BACKOFF);
  let refreshToken = false;
  let tokenRefreshes = 0;
  for (;;) {
    options.signal?.throwIfAborted();
    try {
      return await attempt(refreshToken);
    } catch (error) {
      if (error instanceof MediaFailure || options.signal?.aborted) throw error;
      refreshToken = error instanceof Retry && error.refreshToken;
      if (refreshToken && ++tokenRefreshes > 3) throw new MediaFailure("the media service keeps refusing fresh tokens", "BAD_TOKEN");
      const delay = backoff.next(error instanceof Retry ? error.afterMs : 0);
      options.log?.(`media: ${(error as Error).message}; trying again in ${delay} ms`);
      await sleep(delay, options.signal);
    }
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

// ---- Upload (tus 1.0.0) ----------------------------------------------------------------------

export interface UploadState {
  /** The upload's URL once created. Saved, so a client restarted mid-upload resumes it. */
  location?: string;
  /** Bytes of ciphertext. */
  length: number;
  digest: Uint8Array;
}

/**
 * Uploads a blob, resuming after every kind of failure, and returns its media
 * id. `token(refresh)` supplies a media token (a fresh one when the last was
 * refused); `save()` persists `state` whenever its location changes.
 */
export async function uploadBlob(
  options: TransferOptions & {
    baseUrl: string;
    token: (refresh: boolean) => Promise<string>;
    read: (offset: number, length: number) => Promise<Uint8Array>;
    state: UploadState;
    save: () => Promise<void>;
  },
): Promise<Uint8Array> {
  const { http, state, signal } = options;
  const chunkBytes = options.chunkBytes ?? DEFAULT_CHUNK_BYTES;
  return withRetries(options, async (refreshToken) => {
    const auth = { ...TUS, Authorization: `Bearer ${await options.token(refreshToken)}` };
    let offset: number;
    if (!state.location) {
      const created = await send(http, {
        method: "POST",
        url: `${options.baseUrl.replace(/\/+$/, "")}/v2/media`,
        headers: { ...auth, "Upload-Length": String(state.length), "Upload-Metadata": `sha256 ${base64(state.digest)}` },
        signal,
      });
      if (created.status !== 201 || !created.headers.location) throw classify(created);
      state.location = new URL(created.headers.location, options.baseUrl).href;
      await options.save();
      offset = 0;
    } else {
      // Where did we get to? The server's answer, not our own count, decides.
      const head = await send(http, { method: "HEAD", url: state.location, headers: auth, signal });
      if (head.status === 404 || head.status === 410) return restart(state, options.save, "the unfinished upload expired on the server; starting it again");
      if (head.status !== 200) throw classify(head);
      offset = Number(head.headers["upload-offset"]);
    }
    options.onProgress?.(offset, state.length);

    while (offset < state.length) {
      signal?.throwIfAborted();
      const chunk = await options.read(offset, Math.min(chunkBytes, state.length - offset));
      const reply = await send(http, {
        method: "PATCH",
        url: state.location,
        headers: { ...auth, "Upload-Offset": String(offset), "Content-Type": "application/offset+octet-stream", "Upload-Checksum": `sha256 ${base64(sha256(chunk))}` },
        body: chunk,
        expectContinue: true,
        signal,
      });
      if (reply.status === 204) {
        offset = Number(reply.headers["upload-offset"]);
        options.onProgress?.(offset, state.length);
      } else if (reply.status === 409 && reply.headers["upload-offset"]) {
        offset = Number(reply.headers["upload-offset"]); // we and the server disagreed: the server is right
      } else if (reply.status === 460 && reason(reply).code === "DIGEST_MISMATCH") {
        throw new MediaFailure("the uploaded blob didn't match its own digest", "DIGEST_MISMATCH");
      } else if (reply.status === 460) {
        throw new Retry("a chunk was corrupted on the way; sending it again");
      } else if (reply.status === 404 || reply.status === 410) {
        return restart(state, options.save, "the unfinished upload expired on the server; starting it again");
      } else throw classify(reply);
    }
    return fromBase64url(new URL(state.location).pathname.split("/").pop()!);
  });
}

async function restart(state: UploadState, save: () => Promise<void>, why: string): Promise<never> {
  state.location = undefined;
  await save();
  throw new Retry(why);
}

/** An HTTP request where a network failure becomes a Retry. */
async function send(http: HttpClient, request: HttpRequest): Promise<HttpResponse> {
  try {
    return await http(request);
  } catch (error) {
    if (request.signal?.aborted) throw error;
    throw new Retry(`${request.method} failed: ${(error as Error).message}`);
  }
}

// ---- Download (RFC 9110 range requests) -------------------------------------------------------

/**
 * Downloads a blob into `files` under `name`, continuing after whatever is
 * already there, then checks it against `digest`. Leaves the verified blob in
 * place for decrypting.
 */
export async function downloadBlob(options: TransferOptions & { url: string; files: MediaFiles; name: string; length: number; digest: Uint8Array }): Promise<void> {
  const { http, files, name, length, signal } = options;
  const chunkBytes = options.chunkBytes ?? DEFAULT_CHUNK_BYTES;
  // The blob's ETag is its digest, which the attachment already gave us: a strong validator
  // known before the first byte, so If-Range can protect the partial copy from the start.
  const etag = `"${base64url(options.digest)}"`;
  await withRetries(options, async () => {
    let have = (await files.size(name)) ?? 0;
    if (have > length) {
      await files.remove(name);
      have = 0;
    }
    options.onProgress?.(have, length);
    while (have < length) {
      signal?.throwIfAborted();
      const last = Math.min(have + chunkBytes, length) - 1;
      const reply = await send(http, { method: "GET", url: options.url, headers: { Range: `bytes=${have}-${last}`, "If-Range": etag }, signal });
      if (reply.status === 206) {
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(reply.headers["content-range"] ?? "");
        if (!range || Number(range[1]) !== have || Number(range[3]) !== length) throw new MediaFailure("the server sent a range that doesn't fit the blob", "BAD_RANGE");
        await files.append(name, reply.body);
        have += reply.body.length;
      } else if (reply.status === 200) {
        // The whole blob after all (the server ignored the range): start the copy over.
        await files.remove(name);
        await files.append(name, reply.body);
        have = reply.body.length;
      } else if (reply.status === 416) {
        await files.remove(name);
        have = 0;
      } else if (reply.status === 404) {
        throw new MediaFailure("the file is no longer on the server (blobs expire after 30 days)", "GONE");
      } else throw classify(reply);
      options.onProgress?.(have, length);
    }
  });
  const digest = await digestOf((offset, size) => files.read(name, offset, size), length);
  if (!equalBytes(digest, options.digest)) {
    await files.remove(name);
    throw new MediaFailure("the downloaded blob doesn't match its digest: it was changed on the server or on the way", "CORRUPT");
  }
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function concat(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
