/**
 * The HTTPS bootstrap API (SPEC.md §11): what a device does before it has
 * credentials for the real-time channel. Plain node:http, since a handful of
 * endpoints don't need a framework.
 *
 *   POST /v2/accounts          {username, email, device: {signing_key, name}}  → 202 {pending_id}
 *   POST /v2/accounts/verify   {pending_id, code, prekeys?}                     → 201 {account_id, device_id}
 *   POST /v2/accounts/recover         {email, device: {signing_key, name}}       → 202 {pending_id}
 *   POST /v2/accounts/recover/verify  {pending_id, code, prekeys?}               → 201 {account_id, device_id, username}
 *   POST /v2/devices/link      {code, signing_key, name, prekeys?}              → 202 {request_id}
 *   GET  /v2/devices/link/{id}                                                  → 202 {status: "pending"} | 200 {account_id, device_id, username}
 *   GET  /v2/health                                                             → 200 {ok: true}
 *   /v2/media…                                                                  → the media service (media/service.ts)
 *   anything outside /v2/                                                       → the browser client (webApp.ts)
 */
import { createHash, createPublicKey, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isUnavailable } from "@network-chat/db";
import type { Limits } from "../config.js";
import type { Keys } from "../core/keys.js";
import type { Mailer } from "../lib/mailer.js";
import type { KeyedLimiter } from "../lib/rateLimit.js";
import { MediaService } from "../media/service.js";
import { AccountConflict, type PrekeyUpload, type Store } from "../store.js";
import { expectsContinue, HttpError, json } from "./common.js";
import { cors } from "./cors.js";
import { WebApp } from "./webApp.js";

const MAX_BODY_BYTES = 16 * 1024;
const USERNAME_RE = /^[A-Za-z0-9_.-]{3,32}$/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,63}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
    throw new HttpError(415, "UNSUPPORTED_MEDIA_TYPE", "send JSON with Content-Type: application/json");
  }
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, "TOO_LARGE", "request body too large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "TOO_LARGE", "request body too large");
    chunks.push(chunk as Buffer);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body && typeof body === "object" && !Array.isArray(body)) return body;
  } catch {
    // fall through
  }
  throw new HttpError(400, "BAD_JSON", "the body must be a JSON object");
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string") throw new HttpError(400, "BAD_REQUEST", `${field} is required`);
  return value.trim();
}

/** Bytes in unpadded base64url, of an exact length. */
function binary(value: unknown, field: string, length: number): Uint8Array {
  const encoded = text(value, field);
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.length !== length || bytes.toString("base64url") !== encoded) throw new HttpError(400, "BAD_KEY", `${field} must be ${length} bytes in base64url`);
  return bytes;
}

function keyId(value: unknown, field: string): number {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 0xffffffff) throw new HttpError(400, "BAD_KEY", `${field} must be a key id (1 to 2^32-1)`);
  return value as number;
}

/** `{signed_prekey: {key_id, public_key, signature}, one_time_prekeys: [{key_id, public_key}]}`, all optional. */
function prekeys(value: unknown): PrekeyUpload {
  if (value === undefined || value === null) return { oneTimePrekeys: [] };
  if (typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "BAD_KEY", "prekeys must be an object");
  const body = value as Record<string, unknown>;
  const signed = body.signed_prekey as Record<string, unknown> | undefined;
  const oneTime = body.one_time_prekeys ?? [];
  if (!Array.isArray(oneTime)) throw new HttpError(400, "BAD_KEY", "one_time_prekeys must be a list");
  return {
    signedPrekey: signed
      ? { keyId: keyId(signed.key_id, "signed_prekey.key_id"), publicKey: binary(signed.public_key, "signed_prekey.public_key", 32), signature: binary(signed.signature, "signed_prekey.signature", 64) }
      : undefined,
    oneTimePrekeys: oneTime.map((key: Record<string, unknown>, i) => ({ keyId: keyId(key?.key_id, `one_time_prekeys[${i}].key_id`), publicKey: binary(key?.public_key, `one_time_prekeys[${i}].public_key`, 32) })),
  };
}

/** A raw Ed25519 public key in unpadded base64url, checked by importing it. */
function signingKey(value: unknown, field = "device.signing_key"): Uint8Array {
  const encoded = text(value, field);
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.length !== 32 || bytes.toString("base64url") !== encoded) throw new HttpError(400, "BAD_KEY", "signing_key must be a 32-byte Ed25519 key in base64url");
  try {
    createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: encoded }, format: "jwk" });
  } catch {
    throw new HttpError(400, "BAD_KEY", "signing_key is not a valid Ed25519 public key");
  }
  return bytes;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest();
const newCode = () => String(randomInt(0, 1_000_000)).padStart(6, "0");

/** The `device` a registration or recovery is for. */
function newDevice(value: unknown): { signingKey: Uint8Array; deviceName: string } {
  const device = (value ?? {}) as Record<string, unknown>;
  const name = typeof device.name === "string" ? device.name.trim().slice(0, 64) : "";
  return { signingKey: signingKey(device.signing_key), deviceName: name || "Device" };
}

/** The `pending_id` and `code` that finish a registration or recovery. */
function confirmation(body: Record<string, unknown>): { pendingId: string; code: string } {
  const pendingId = text(body.pending_id, "pending_id");
  const code = text(body.code, "code");
  if (!UUID_RE.test(pendingId)) throw new HttpError(400, "BAD_REQUEST", "pending_id is not valid");
  if (!/^\d{6}$/.test(code)) throw new HttpError(400, "BAD_CODE", "the code is 6 digits");
  return { pendingId, code };
}

export interface ApiDependencies {
  store: Store;
  keys: Keys;
  mailer: Mailer;
  limits: Limits;
  registrationLimiter: KeyedLimiter;
  /** Who sent a request, for the per-address limit (requestAddress). */
  addressOf: (req: IncomingMessage) => string;
  media?: MediaService;
  web?: WebApp;
  /** Origins besides our own whose pages may call the API (cors.ts). */
  appOrigins: readonly string[];
  /** What /v2/health reports. A draining server answers 503, so load balancers stop sending it new connections. */
  health?: () => { draining: boolean } & Record<string, unknown>;
  log: (message: string) => void;
}

export function createApi({ store, keys, mailer, limits, registrationLimiter, addressOf, media, web, appOrigins, health, log }: ApiDependencies) {
  function limitByAddress(req: IncomingMessage): void {
    const bucket = registrationLimiter.bucket(addressOf(req));
    if (!bucket.take()) {
      const seconds = Math.max(1, Math.ceil(bucket.retryAfterMs() / 1000));
      throw new HttpError(429, "RATE_LIMITED", "too many registration requests from this address", { "Retry-After": String(seconds) });
    }
  }

  /** Sends a code. If that fails, forgets what it was for, so nothing waits for (or is counted for) a code nobody got. */
  async function deliver(sending: Promise<void>, undo: () => Promise<void>): Promise<void> {
    try {
      await sending;
    } catch (error) {
      log(`[email] not sent: ${(error as Error).message}`);
      await undo().catch(() => {}); // it expires by itself anyway
      throw new HttpError(503, "EMAIL_FAILED", "the code couldn't be emailed; check the address, or try again in a few minutes", { "Retry-After": "60" });
    }
  }

  async function register(req: IncomingMessage, res: ServerResponse): Promise<void> {
    limitByAddress(req);
    const body = await readJson(req);
    const username = text(body.username, "username");
    const email = text(body.email, "email").toLowerCase();
    if (!USERNAME_RE.test(username)) throw new HttpError(400, "BAD_USERNAME", "usernames are 3-32 letters, digits, dots, underscores, or hyphens");
    if (email.length > 254 || !EMAIL_RE.test(email)) throw new HttpError(400, "BAD_EMAIL", "that doesn't look like an email address");
    const device = newDevice(body.device);

    const taken = await store.takenFields(username, email);
    // The email first: someone back with both of theirs needs to hear that they can recover the account.
    if (taken.email) throw new HttpError(409, "EMAIL_TAKEN", "that email already has an account");
    if (taken.username) throw new HttpError(409, "USERNAME_TAKEN", "that username is taken");

    const id = randomUUID();
    const code = newCode();
    await store.createRegistration({
      id,
      username,
      email,
      ...device,
      codeHash: sha256(code),
      expiresAt: new Date(Date.now() + limits.registrationTtlMs),
    });
    await deliver(mailer.sendVerificationCode(email, username, code), () => store.deleteRegistration(id));
    json(res, 202, { pending_id: id });
  }

  async function verify(req: IncomingMessage, res: ServerResponse): Promise<void> {
    limitByAddress(req);
    const body = await readJson(req);
    const { pendingId, code } = confirmation(body);
    const uploaded = prekeys(body.prekeys);

    const registration = await store.registration(pendingId);
    if (!registration) throw new HttpError(404, "NOT_FOUND", "no pending registration with that id");
    if (registration.expiresAt.getTime() < Date.now()) {
      await store.deleteRegistration(pendingId);
      throw new HttpError(410, "EXPIRED", "the code expired; register again");
    }
    if (registration.attempts >= limits.registrationMaxAttempts) {
      await store.deleteRegistration(pendingId);
      throw new HttpError(429, "TOO_MANY_ATTEMPTS", "too many wrong codes; register again");
    }
    if (!timingSafeEqual(sha256(code), registration.codeHash)) {
      await store.recordFailedAttempt(pendingId);
      throw new HttpError(400, "WRONG_CODE", "that code isn't right");
    }
    const problem = keys.checkUpload(registration.signingKey, uploaded);
    if (problem) throw new HttpError(400, "BAD_KEY", problem);
    try {
      const { accountId, deviceId } = await store.completeRegistration(registration, uploaded);
      log(`[api] registered ${registration.username} as account ${accountId}`);
      // account_id is a u64: sent as a decimal string, since JSON numbers lose precision past 2^53.
      json(res, 201, { account_id: accountId.toString(), device_id: deviceId });
    } catch (error) {
      if (error instanceof AccountConflict) throw new HttpError(409, error.field === "email" ? "EMAIL_TAKEN" : "USERNAME_TAKEN", error.message);
      throw error;
    }
  }

  /** Someone lost every device: a code to the account's address proves it's theirs (SPEC.md §5.10). */
  async function recover(req: IncomingMessage, res: ServerResponse): Promise<void> {
    limitByAddress(req);
    const body = await readJson(req);
    const email = text(body.email, "email").toLowerCase();
    const device = newDevice(body.device);
    const id = randomUUID();
    const code = newCode();
    const started = await store.startRecovery(
      { id, email, ...device, codeHash: sha256(code), expiresAt: new Date(Date.now() + limits.registrationTtlMs) },
      limits.maxRecoveriesPerDay,
    );
    if (started.outcome === "no-account") throw new HttpError(404, "NO_ACCOUNT", "no account uses that email address");
    if (started.outcome === "too-many") {
      const seconds = Math.max(1, Math.ceil(started.retryAfterMs / 1000));
      throw new HttpError(429, "TOO_MANY_RECOVERIES", "this account was sent too many recovery codes today; try again tomorrow", { "Retry-After": String(seconds) });
    }
    await deliver(mailer.sendRecoveryCode(email, started.username, code), () => store.deleteRecovery(id));
    json(res, 202, { pending_id: id });
  }

  async function verifyRecovery(req: IncomingMessage, res: ServerResponse): Promise<void> {
    limitByAddress(req);
    const body = await readJson(req);
    const { pendingId, code } = confirmation(body);
    const uploaded = prekeys(body.prekeys);
    const recovery = await store.spendRecoveryAttempt(pendingId, limits.registrationMaxAttempts);
    if (recovery === "unknown") throw new HttpError(404, "NOT_FOUND", "no pending recovery with that id");
    if (recovery === "expired") throw new HttpError(410, "EXPIRED", "the code expired; ask for a new one");
    if (recovery === "exhausted") throw new HttpError(429, "TOO_MANY_ATTEMPTS", "too many wrong codes; ask for a new one");
    if (!timingSafeEqual(sha256(code), recovery.codeHash)) throw new HttpError(400, "WRONG_CODE", "that code isn't right");
    const problem = keys.checkUpload(recovery.signingKey, uploaded);
    if (problem) throw new HttpError(400, "BAD_KEY", problem);
    const recovered = await keys.recover(recovery, uploaded);
    if (!recovered) throw new HttpError(404, "NOT_FOUND", "that recovery was already used");
    json(res, 201, { account_id: recovered.accountId.toString(), device_id: recovered.deviceId, username: recovered.username });
  }

  /** A new device redeems the primary's link code (SPEC.md §5.8). */
  async function link(req: IncomingMessage, res: ServerResponse): Promise<void> {
    limitByAddress(req);
    const body = await readJson(req);
    const code = text(body.code, "code");
    const key = signingKey(body.signing_key, "signing_key");
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 64) : "Device";
    const uploaded = prekeys(body.prekeys);
    const problem = keys.checkUpload(key, uploaded);
    if (problem) throw new HttpError(400, "BAD_KEY", problem);
    const request = await keys.requestLink({ code, signingKey: key, name, prekeys: uploaded });
    if (!request) throw new HttpError(404, "NO_SUCH_CODE", "that link code is unknown, used, or expired");
    json(res, 202, { request_id: request.requestId });
  }

  /** The new device waits for the primary's approval by polling. */
  async function linkStatus(res: ServerResponse, id: string): Promise<void> {
    if (!UUID_RE.test(id)) throw new HttpError(404, "NOT_FOUND", "no such link request");
    const status = await keys.linkStatus(id);
    if (!status) throw new HttpError(404, "NOT_FOUND", "no such link request, or it expired");
    if (status.status === "pending") return json(res, 202, { status: "pending" });
    json(res, 200, { account_id: status.accountId.toString(), device_id: status.deviceId, username: status.username });
  }

  const posts = new Map([
    ["/v2/accounts", register],
    ["/v2/accounts/verify", verify],
    ["/v2/accounts/recover", recover],
    ["/v2/accounts/recover/verify", verifyRecovery],
    ["/v2/devices/link", link],
  ]);

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", "http://placeholder").pathname;
    if (path.startsWith("/v2/") && cors(req, res, appOrigins)) return; // a preflight, answered
    if (media && MediaService.handles(path)) return media.handle(req, res, path);
    if (web && WebApp.handles(path)) {
      return web.handle(req, res, path).catch((error) => {
        log(`[web] ${req.method} ${path} failed: ${(error as Error).stack ?? error}`);
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end();
      });
    }
    // These small JSON bodies are always wanted: let a client that asked with Expect: 100-continue send it.
    if (expectsContinue(req)) res.writeContinue();
    try {
      if (path === "/v2/health") {
        if (req.method !== "GET") throw new HttpError(405, "METHOD_NOT_ALLOWED", "use GET", { Allow: "GET" });
        const status = health?.() ?? { draining: false };
        return json(res, status.draining ? 503 : 200, { ok: !status.draining, ...status }, status.draining ? { "Retry-After": "5" } : {});
      }
      const post = posts.get(path);
      if (post) {
        if (req.method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "use POST", { Allow: "POST" });
        return await post(req, res);
      }
      if (path.startsWith("/v2/devices/link/")) {
        if (req.method !== "GET") throw new HttpError(405, "METHOD_NOT_ALLOWED", "use GET", { Allow: "GET" });
        return await linkStatus(res, path.slice("/v2/devices/link/".length));
      }
      throw new HttpError(404, "NOT_FOUND", "no such endpoint");
    } catch (error) {
      if (res.headersSent) return void res.destroy();
      if (error instanceof HttpError) return json(res, error.status, { error: { code: error.code, message: error.message } }, error.headers);
      if (isUnavailable(error)) return json(res, 503, { error: { code: "UNAVAILABLE", message: "the database is unavailable" } }, { "Retry-After": "1" });
      log(`[api] ${req.method} ${path} failed: ${(error as Error).stack ?? error}`);
      json(res, 500, { error: { code: "INTERNAL", message: "internal error" } });
    }
  };
}
