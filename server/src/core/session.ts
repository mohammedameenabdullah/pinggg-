/**
 * One client connection, from HELLO to close (SPEC.md §4-§8): the gateway's
 * half of the gateway/router split.
 *
 *   await-hello ──HELLO──► await-auth ──AUTH──► active ──BYE/error/timeout──► closing ──► closed
 *
 * What a gateway does itself: the handshake and authentication, heartbeats,
 * rate limits, the delivery window, presence subscriptions, and media tokens,
 * all of which belong to the connection. Every other request (SEND, RECEIPT,
 * groups, keys, lookups) is forwarded, as the frame it arrived as, to the
 * router that owns the account (core/routerService.ts), and the router's
 * answer is written back without being looked at.
 *
 * Frames are processed strictly in arrival order, one at a time, so a device's
 * SENDs are accepted in the order it sent them, even when they go to another
 * process. Delivery runs alongside: the pump keeps at most `delivery_window`
 * DELIVER frames unacknowledged and refills the window from the inbox whenever
 * an ack arrives or a router reports new entries. Within the window it writes
 * only as fast as the socket takes the bytes, so TCP's own flow control paces
 * a device with a long backlog or a slow link.
 */
import { randomBytes } from "node:crypto";
import { BinaryWriter, WireType } from "@bufbuild/protobuf/wire";
import { isUnavailable } from "@network-chat/db";
import {
  authTranscript,
  Bye_Reason,
  decodeFrame,
  encodeFrame,
  encodeMessage,
  FrameType,
  frameTypeName,
  ProtocolError_Code,
  SERVER_NONCE_BYTES,
  toHex,
  type DecodedFrame,
  type Frame,
  type FrameError,
  type PayloadInit,
  type PayloadOf,
} from "@network-chat/protocol";
import type { Limits } from "../config.js";
import { verifyEd25519 } from "../lib/ed25519.js";
import { KeyedLimiter, TokenBucket } from "../lib/rateLimit.js";
import type { MediaService } from "../media/service.js";
import type { DeviceAddress, Store } from "../store.js";
import type { FrameChannel } from "../transport/channel.js";
import { badRequest, RequestError } from "./errors.js";
import type { Keys } from "./keys.js";
import type { PresenceService } from "./presence.js";
import type { SessionRegistry } from "./registry.js";
import { ROUTED_TYPES } from "./routerService.js";

type State = "await-hello" | "await-auth" | "active" | "closing" | "closed";

/** Hands a request to the router that owns the sender's account; resolves with its answer (complete frames). */
export type Forward = (sender: DeviceAddress, frame: Frame) => Promise<Uint8Array>;

export interface SessionContext {
  limits: Limits;
  serverId: string;
  store: Store;
  registry: SessionRegistry<Session>;
  forward: Forward;
  keys: Keys;
  media: MediaService;
  presence: PresenceService;
  /** Failed AUTH attempts per remote address (SPEC.md §10). */
  authLimiter: KeyedLimiter;
  log: (message: string) => void;
}

const CLOSE_GRACE_MS = 5_000;

type BucketName = "send" | "receipt" | "presence" | "lookup" | "groups" | "keys" | "media";

/** Which token bucket each forwarded request spends: admission control at the edge, before any router works on it. */
const BUCKET_OF: ReadonlyMap<number, BucketName> = new Map([
  [FrameType.SEND, "send"],
  [FrameType.RECEIPT, "receipt"],
  [FrameType.DEVICES_GET, "lookup"],
  [FrameType.PROFILES_GET, "lookup"],
  [FrameType.CONVERSATIONS_GET, "lookup"],
  [FrameType.RECEIPTS_GET, "lookup"],
  [FrameType.KEYS_GET, "lookup"],
  [FrameType.GROUP_CREATE, "groups"],
  [FrameType.GROUP_UPDATE, "groups"],
  [FrameType.KEYS_UPLOAD, "keys"],
  [FrameType.DEVICE_LIST_PUBLISH, "keys"],
  [FrameType.LINK_CREATE, "keys"],
  [FrameType.BACKUP_KEY_GET, "keys"],
]);

/**
 * A DELIVER frame built straight from the stored envelope bytes. The protobuf
 * wire format of Deliver is just field 1 (varint seq) and field 2 (length-
 * delimited envelope), so the envelope never has to be decoded and re-encoded.
 */
function deliverFrame(seq: bigint, envelope: Uint8Array): Uint8Array {
  const payload = new BinaryWriter().tag(1, WireType.Varint).uint64(seq).tag(2, WireType.LengthDelimited).bytes(envelope).finish();
  return encodeFrame(FrameType.DELIVER, 0, payload);
}

export class Session {
  accountId = 0n;
  deviceId = 0;
  readonly connId: number;
  private state: State = "await-hello";
  private authenticated = false;
  private nonce: Uint8Array = new Uint8Array(0);
  private heartbeatMs = 0;
  private handshakeTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private forceCloseTimer: NodeJS.Timeout | null = null;
  private lastReceivedAt = Date.now();
  private lastPingAt = 0;

  // Frame processing: a promise chain keeps frames in order.
  private queue: Promise<void> = Promise.resolve();
  private queued = 0;

  // Delivery window (SPEC.md §5.3).
  private sentSeq = 0n;
  private inflight: bigint[] = [];
  private pumping = false;
  private pumpAgain = false;
  private caughtUpSent = false;
  /** Wakes the pump while it waits for the socket to drain. */
  private wakePump: (() => void) | null = null;
  /** Set once the shared registry knows this connection; the inbox is read only after that. */
  private registered = false;

  private readonly buckets: Record<BucketName, TokenBucket>;
  private readonly typingLimiter: KeyedLimiter;

  constructor(
    readonly channel: FrameChannel,
    private readonly ctx: SessionContext,
  ) {
    const { rates } = ctx.limits;
    this.connId = ctx.registry.newConnId();
    this.buckets = {
      send: TokenBucket.of(rates.send),
      receipt: TokenBucket.of(rates.receipt),
      presence: TokenBucket.of(rates.presenceSubscribe),
      lookup: TokenBucket.of(rates.lookup),
      groups: TokenBucket.of(rates.groups),
      keys: TokenBucket.of(rates.keys),
      media: TokenBucket.of(rates.media),
    };
    this.typingLimiter = new KeyedLimiter(rates.typing);
    channel.on("frame", (frame) => this.enqueue(frame));
    channel.on("frameError", (error) => this.frameError(error));
    channel.on("drain", () => this.wakePump?.());
    channel.on("close", () => this.closed());
    this.armHandshakeTimer();
  }

  get address(): DeviceAddress {
    return { accountId: this.accountId, deviceId: this.deviceId };
  }

  get isActive(): boolean {
    return this.state === "active";
  }

  private describe(): string {
    return this.authenticated ? `${this.accountId}/${this.deviceId} (${this.channel.transport} ${this.channel.remoteAddress})` : `${this.channel.transport} ${this.channel.remoteAddress}`;
  }

  // ---- Output -------------------------------------------------------------------------

  send<T extends FrameType>(type: T, message: PayloadInit<T>, id = 0): void {
    this.write(encodeMessage(type, message, id));
  }

  /** Returns false if the socket has enough for now. Replies go out regardless, up to a cap; the pump waits. */
  private write(frames: Uint8Array): boolean {
    if (this.state === "closing" || this.state === "closed") return false;
    if (frames.length === 0) return true;
    const room = this.channel.send(frames);
    // Bounded memory per connection: a client that asks and asks but doesn't read
    // the answers can't pile them up in this process (SPEC.md §5.3).
    const { bufferedBytes } = this.channel;
    if (bufferedBytes > this.ctx.limits.slowConsumerBytes) this.dropSlowConsumer(`${bufferedBytes} bytes unsent`);
    return room;
  }

  /** Closes at once: a BYE would only wait behind everything the device hasn't read. */
  private dropSlowConsumer(why: string): void {
    this.ctx.log(`[session] ${this.describe()} dropped: slow consumer (${why})`);
    this.state = "closing";
    this.channel.destroy();
  }

  private sendError(id: number, code: ProtocolError_Code, message: string, options: RequestError["options"] = {}): void {
    this.send(FrameType.ERROR, { code, message, retryAfterMs: options.retryAfterMs ?? 0, details: options.details }, id);
  }

  /** Sends BYE, then closes once it's flushed (or after a grace period if the peer has gone quiet). */
  bye(reason: Bye_Reason, message: string, retryAfterMs = 0): void {
    if (this.state === "closing" || this.state === "closed") return;
    this.send(FrameType.BYE, { reason, message, retryAfterMs });
    this.state = "closing";
    this.stopTimers();
    this.channel.end();
    this.forceCloseTimer = setTimeout(() => this.channel.destroy(), CLOSE_GRACE_MS);
    this.forceCloseTimer.unref();
  }

  /** A fatal error: ERROR, then BYE, then close (SPEC.md §9). */
  private fatal(code: ProtocolError_Code, message: string, reason: Bye_Reason = Bye_Reason.PROTOCOL_ERROR): void {
    if (this.state === "closing" || this.state === "closed") return;
    this.sendError(0, code, message);
    this.bye(reason, message);
  }

  private frameError(error: FrameError): void {
    this.fatal(error.code === "FRAME_TOO_LARGE" ? ProtocolError_Code.FRAME_TOO_LARGE : ProtocolError_Code.BAD_FRAME, error.message);
  }

  // ---- Input --------------------------------------------------------------------------

  private enqueue(frame: Frame): void {
    if (this.state === "closing" || this.state === "closed") return;
    this.lastReceivedAt = Date.now();
    if (this.queued >= this.ctx.limits.maxQueuedFrames) {
      this.fatal(ProtocolError_Code.OVERLOADED, "too many frames waiting to be processed");
      return;
    }
    this.queued++;
    this.queue = this.queue
      .then(() => this.handle(frame))
      .catch((error: Error) => this.ctx.log(`[session] ${this.describe()} handler crashed: ${error.stack ?? error.message}`))
      .finally(() => {
        this.queued--;
      });
  }

  private async handle(frame: Frame): Promise<void> {
    if (this.state === "closing" || this.state === "closed") return;
    let decoded: DecodedFrame | undefined;
    try {
      decoded = decodeFrame(frame); // validated here, so a malformed frame never travels further
    } catch (error) {
      return this.frameError(error as FrameError);
    }
    if (!decoded) {
      if (this.state !== "active") return this.fatal(ProtocolError_Code.NOT_AUTHENTICATED, `${frameTypeName(frame.type)} before AUTH_OK`);
      return this.sendError(frame.id, ProtocolError_Code.UNKNOWN_TYPE, `unknown frame type ${frameTypeName(frame.type)}`);
    }
    try {
      await this.dispatch(decoded, frame);
    } catch (error) {
      this.requestFailed(decoded.id, error);
    }
  }

  private requestFailed(id: number, error: unknown): void {
    if (error instanceof RequestError) return this.sendError(id, error.code, error.message, error.options);
    if (isUnavailable(error)) return this.sendError(id, ProtocolError_Code.OVERLOADED, "the database is unavailable", { retryAfterMs: 1_000 });
    this.ctx.log(`[session] ${this.describe()} request failed: ${(error as Error).stack ?? error}`);
    this.sendError(id, ProtocolError_Code.INTERNAL, "internal error; it's safe to retry");
  }

  private async dispatch(decoded: DecodedFrame, frame: Frame): Promise<void> {
    switch (decoded.type) {
      case FrameType.PING:
        return this.send(FrameType.PONG, { nonce: decoded.message.nonce }, decoded.id);
      case FrameType.PONG:
        return;
      case FrameType.BYE:
        this.state = "closing";
        this.channel.end();
        return;
      case FrameType.HELLO:
        return this.hello(decoded.id, decoded.message);
      case FrameType.AUTH:
        return this.auth(decoded.id, decoded.message);
    }
    if (this.state !== "active") return this.fatal(ProtocolError_Code.NOT_AUTHENTICATED, `${frameTypeName(decoded.type)} before AUTH_OK`);
    switch (decoded.type) {
      case FrameType.DELIVER_ACK:
        return this.acknowledge(decoded.message.upToSeq);
      case FrameType.PRESENCE_SUBSCRIBE:
        return this.subscribePresence(decoded.id, decoded.message);
      case FrameType.MEDIA_TOKEN_GET:
        // The control plane hands out a credential for the data plane (SPEC.md §5.9): blobs never use this connection.
        this.spend(this.buckets.media, "MEDIA_TOKEN_GET");
        return this.send(FrameType.MEDIA_TOKEN, this.ctx.media.token(this.address), decoded.id);
      case FrameType.TYPING:
        if (!this.typingLimiter.take(toHex(decoded.message.conversationId))) return; // best effort: excess is dropped
        this.write(await this.ctx.forward(this.address, frame));
        return;
    }
    if (!ROUTED_TYPES.has(decoded.type)) throw badRequest(`${frameTypeName(decoded.type)} is sent by servers, not clients`);
    const bucket = BUCKET_OF.get(decoded.type);
    if (bucket) this.spend(this.buckets[bucket], frameTypeName(decoded.type));
    this.write(await this.ctx.forward(this.address, frame));
  }

  private spend(bucket: TokenBucket, what: string): void {
    if (!bucket.take()) throw new RequestError(ProtocolError_Code.RATE_LIMITED, `${what} rate limit reached`, { retryAfterMs: bucket.retryAfterMs() });
  }

  // ---- Handshake (SPEC.md §4) -------------------------------------------------------

  private armHandshakeTimer(): void {
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    this.handshakeTimer = setTimeout(() => this.bye(Bye_Reason.IDLE_TIMEOUT, "handshake not completed in time"), this.ctx.limits.handshakeTimeoutMs);
  }

  private hello(id: number, hello: PayloadOf<typeof FrameType.HELLO>): void {
    if (this.state !== "await-hello") return this.fatal(ProtocolError_Code.BAD_REQUEST, "HELLO was already received");
    if (!hello.versions.includes(2)) {
      return this.fatal(ProtocolError_Code.UNSUPPORTED_VERSION, `this server speaks version 2; the client offered ${hello.versions.join(", ") || "nothing"}`);
    }
    const { heartbeatDefaultMs, heartbeatMinMs, heartbeatMaxMs, maxFrameBytes, deliveryWindow } = this.ctx.limits;
    this.heartbeatMs = Math.min(heartbeatMaxMs, Math.max(heartbeatMinMs, hello.keepaliveHintMs || heartbeatDefaultMs));
    this.nonce = randomBytes(SERVER_NONCE_BYTES);
    this.state = "await-auth";
    this.armHandshakeTimer();
    this.send(
      FrameType.WELCOME,
      {
        version: 2,
        serverNonce: this.nonce,
        heartbeatMs: this.heartbeatMs,
        maxFrameBytes,
        deliveryWindow,
        serverTimeMs: BigInt(Date.now()),
        serverId: this.ctx.serverId,
      },
      id,
    );
  }

  private async auth(id: number, auth: PayloadOf<typeof FrameType.AUTH>): Promise<void> {
    if (this.state !== "await-auth") return this.fatal(ProtocolError_Code.BAD_REQUEST, "AUTH must follow WELCOME, once");
    const limiter = this.ctx.authLimiter.bucket(this.channel.remoteAddress);
    if (!limiter.take()) {
      this.sendError(id, ProtocolError_Code.RATE_LIMITED, "too many sign-in attempts from this address", { retryAfterMs: limiter.retryAfterMs() });
      return this.bye(Bye_Reason.AUTH_FAILED, "rate limited");
    }
    const address = { accountId: auth.accountId, deviceId: auth.deviceId };
    const key = await this.ctx.store.signingKey(address);
    if (this.state !== "await-auth") return;
    if (!key || !verifyEd25519(key, authTranscript(this.nonce, auth.accountId, auth.deviceId), auth.signature)) {
      this.ctx.log(`[session] ${this.describe()} failed AUTH as ${auth.accountId}/${auth.deviceId}`);
      this.sendError(id, ProtocolError_Code.AUTH_FAILED, "unknown device or bad signature");
      return this.bye(Bye_Reason.AUTH_FAILED, "authentication failed");
    }
    // Only failures count. Everyone on a campus or mobile network can share one address (NAT), and after a
    // deploy they all sign in again at once.
    limiter.giveBack();
    this.accountId = auth.accountId;
    this.deviceId = auth.deviceId;
    const backlog = await this.ctx.store.inboxBacklog(address);
    const keys = await this.ctx.keys.status(address);
    const deviceListVersion = await this.ctx.store.deviceListVersion(address.accountId);
    if (this.state !== "await-auth") return;

    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    this.handshakeTimer = null;
    this.state = "active";
    this.authenticated = true;
    this.send(FrameType.AUTH_OK, { inboxBacklog: backlog, serverTimeMs: BigInt(Date.now()), oneTimePrekeys: keys.oneTimePrekeys, deviceListVersion }, id);
    this.startHeartbeat();
    // Register only after AUTH_OK is queued, so no DELIVER can overtake it, and
    // read the inbox only once the registry knows where this device is: a
    // message placed in between is then found by that read, not missed.
    const registration = await this.ctx.registry.register(this);
    this.registered = true;
    this.ctx.presence.accountConnected(this.accountId, registration);
    this.ctx.log(`[session] ${this.describe()} authenticated; ${backlog} waiting`);
    if (this.state === "active") void this.pump();
  }

  // ---- Liveness (SPEC.md §7) --------------------------------------------------------

  private startHeartbeat(): void {
    const { deadPeerSlackMs } = this.ctx.limits;
    const tick = Math.max(25, Math.min(this.heartbeatMs / 2, 5_000));
    this.heartbeatTimer = setInterval(() => {
      const idle = Date.now() - this.lastReceivedAt;
      if (idle >= 2 * this.heartbeatMs + deadPeerSlackMs) {
        this.ctx.log(`[session] ${this.describe()} silent for ${idle} ms: closing`);
        this.bye(Bye_Reason.IDLE_TIMEOUT, "no traffic from the client");
        this.channel.destroy(); // a silent peer won't complete a graceful close
        return;
      }
      if (idle >= this.heartbeatMs && this.lastPingAt <= this.lastReceivedAt) {
        this.lastPingAt = Date.now();
        this.send(FrameType.PING, { nonce: randomBytes(8) });
      }
    }, tick);
  }

  private stopTimers(): void {
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.handshakeTimer = this.heartbeatTimer = null;
  }

  // ---- Delivery (SPEC.md §5.3) ------------------------------------------------------

  /** New entries may be in the inbox. */
  notify(): void {
    if (this.state === "active" && this.registered) void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    const window = this.ctx.limits.deliveryWindow;
    try {
      do {
        this.pumpAgain = false;
        while (this.state === "active" && this.inflight.length < window) {
          const entries = await this.ctx.store.inboxAfter(this.address, this.sentSeq, window - this.inflight.length);
          if (this.state !== "active") return;
          if (entries.length === 0) {
            if (!this.caughtUpSent) {
              this.caughtUpSent = true;
              this.send(FrameType.CAUGHT_UP, {});
            }
            break;
          }
          for (const entry of entries) {
            const room = this.write(deliverFrame(entry.seq, entry.envelope));
            this.sentSeq = entry.seq;
            this.inflight.push(entry.seq);
            if (!room) await this.drained();
            if (this.state !== "active") return;
          }
        }
      } while (this.pumpAgain && this.state === "active");
    } catch (error) {
      if (this.state !== "active") return;
      this.ctx.log(`[session] ${this.describe()} delivery stalled: ${(error as Error).message}; retrying`);
      setTimeout(() => this.notify(), 1_000).unref();
    } finally {
      this.pumping = false;
    }
  }

  /**
   * Resolves once the socket has taken everything queued, or the connection is
   * over. Slow is fine; a socket that takes nothing at all for `slowConsumerMs`
   * belongs to a device that stopped reading, and is dropped.
   */
  private drained(): Promise<void> {
    return new Promise((resolve) => {
      const { slowConsumerMs } = this.ctx.limits;
      const timer = setTimeout(() => {
        if (this.state === "active") this.dropSlowConsumer(`${this.channel.bufferedBytes} bytes unsent for ${slowConsumerMs} ms`);
      }, slowConsumerMs);
      this.wakePump = () => {
        clearTimeout(timer);
        this.wakePump = null;
        resolve();
      };
    });
  }

  private async acknowledge(upToSeq: bigint): Promise<void> {
    // Never let an ack delete entries that haven't been sent on this connection.
    const upTo = upToSeq > this.sentSeq ? this.sentSeq : upToSeq;
    if (upTo <= 0n) return;
    await this.ctx.store.acknowledge(this.address, upTo);
    this.inflight = this.inflight.filter((seq) => seq > upTo);
    if (this.registered) void this.pump();
  }

  // ---- Presence -----------------------------------------------------------------------------

  private async subscribePresence(id: number, request: PayloadOf<typeof FrameType.PRESENCE_SUBSCRIBE>): Promise<void> {
    this.spend(this.buckets.presence, "PRESENCE_SUBSCRIBE");
    if (request.accountIds.length > this.ctx.limits.maxPresenceSubscriptions) {
      throw badRequest(`at most ${this.ctx.limits.maxPresenceSubscriptions} presence subscriptions`);
    }
    const states = await this.ctx.presence.subscribe(this, [...new Set(request.accountIds)]);
    this.send(FrameType.OK, {}, id);
    for (const state of states) this.send(FrameType.PRESENCE, state);
  }

  // ---- Shutdown -------------------------------------------------------------------------

  /** Another connection for this device authenticated. */
  replaced(): void {
    this.bye(Bye_Reason.REPLACED, "this device connected again elsewhere");
  }

  /** The primary removed this device from the account's list, or the account was recovered. */
  revoked(): void {
    this.bye(Bye_Reason.DEVICE_REVOKED, "this device was removed from the account");
  }

  /** Server shutdown: reconnect after `retryAfterMs` (spread out across clients). */
  drain(retryAfterMs: number): void {
    this.bye(Bye_Reason.SERVER_SHUTDOWN, "server is shutting down", retryAfterMs);
  }

  private closed(): void {
    if (this.state === "closed") return;
    this.state = "closed";
    this.stopTimers();
    this.wakePump?.();
    if (this.forceCloseTimer) clearTimeout(this.forceCloseTimer);
    this.ctx.presence.unsubscribe(this);
    if (this.authenticated) {
      void this.ctx.registry.unregister(this).then((wentOffline) => {
        if (wentOffline) this.ctx.presence.accountDisconnected(this.accountId);
      });
    }
    this.ctx.log(`[session] ${this.describe()} closed`);
  }
}
