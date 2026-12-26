/**
 * An NCP/2 client (protocol/SPEC.md): one device's connection to the relay,
 * and the local state that makes delivery reliable.
 *
 * - **Connection lifecycle:** connect, HELLO, sign the AUTH challenge, stay
 *   ACTIVE with heartbeats; on any failure, reconnect after an exponential
 *   backoff with full jitter (or the server's retry hint).
 * - **Receiving:** DELIVER frames are applied to the local store in sequence
 *   order, the store is saved, and only then is DELIVER_ACK sent, so nothing
 *   is acknowledged that a crash could lose. Redelivered entries (an ack lost
 *   on the way) are recognised by their sequence number and only re-acked.
 * - **Sending:** messages wait in a persistent outbox and are sent one at a
 *   time with the same msg_id until the server acknowledges them, so retries
 *   after a reconnect can't duplicate anything. A stale device list
 *   (MISMATCHED_DEVICES) is refreshed and the message re-sent.
 * - **Receipts:** "delivered" is sent only after a message is stored, and
 *   "read" when the user opens the chat; both wait in a persistent queue until
 *   the server accepts them.
 * - **End-to-end encryption** (e2ee.ts): every message is encrypted on this
 *   device for each recipient device it trusts, and decrypted here. The layers
 *   above only ever handle plaintext Content; the server only ever sees
 *   ciphertext.
 * - **Files** (media.ts): encrypted on this device, uploaded over HTTPS in
 *   resumable chunks by a worker of their own, then sent as a small message
 *   holding the blob's id, key and digest. Text never waits behind an upload,
 *   and blobs never touch the real-time connection.
 */
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  Bye_Reason,
  ContentSchema,
  ConversationKind,
  decodeFrame,
  directConversationId,
  encodeMessage,
  FrameType,
  Kind,
  ProtocolError_Code,
  ReceiptType,
  Role,
  SystemNotice_Event,
  toHex,
  uuidv7,
  type Attachment,
  type Content,
  type DecodedFrame,
  type Envelope,
  type Frame,
  type PayloadInit,
  type PayloadOf,
} from "@network-chat/protocol";
import { Backoff, DEFAULT_BACKOFF, type BackoffOptions } from "./backoff.js";
import { mergeHistory, openBackup, sealBackup } from "./backup.js";
import { decryptBlob, encryptBlob, mediaLayout, type BlobSource } from "./crypto/media.js";
import { E2ee, emptyCryptoState, NotReady, SendBlocked, Undecryptable, type LinkRequestState, type OwnDevice } from "./e2ee.js";
import { Emitter } from "./emitter.js";
import { signAuthChallenge, type Identity } from "./identity.js";
import { downloadBlob, MediaFailure, mediaUrl, uploadBlob, type HttpClient, type MediaFiles, type UploadState } from "./media.js";
import {
  compareSeq,
  lastSeq,
  type AttachmentInfo,
  type ClientState,
  type ClientStore,
  type ConversationState,
  type Member,
  type OutboxItem,
  type PendingReceipt,
  type StoredMessage,
  type SystemEvent,
} from "./store.js";
import type { FrameConnection, Transport } from "./transport.js";

export type ConnectionState = "idle" | "connecting" | "authenticating" | "active" | "offline" | "stopped" | "replaced" | "rejected" | "revoked";

export interface PresenceUpdate {
  accountId: bigint;
  online: boolean;
  lastSeenMs: number;
}

export interface ClientEvents extends Record<string, unknown[]> {
  state: [ConnectionState];
  /** A new message: received, synced from another of this account's devices, or just queued here. */
  message: [StoredMessage];
  /** An existing message changed: sent, delivered, read, or failed. */
  updated: [StoredMessage];
  /** Everything that was waiting when this connection started has been processed. */
  caughtUp: [];
  presence: [PresenceUpdate];
  typing: [{ conversationId: string; accountId: bigint; active: boolean }];
  profiles: [];
  /** A conversation's details changed: kind, title, members, roles. */
  conversation: [string];
  /** The server reported a new key for this account: sending to it waits until acceptKeyChange(). */
  keyChange: [bigint];
  /** Primary device: a new device asks to be linked (compare the fingerprint, then approveLink). */
  linkRequest: [LinkRequestState & { fingerprint: string }];
  /** Progress of a file's upload or download, in bytes of its encrypted blob. */
  transfer: [{ conversationId: string; msgId: string; direction: "up" | "down"; done: number; total: number }];
  error: [Error];
}

/** The media service (SPEC.md §5.9): files travel over HTTPS, never on the real-time connection. */
export interface MediaOptions {
  http: HttpClient;
  /** Where partial blobs wait (on disk in a real client, so transfers resume after a restart). */
  files: MediaFiles;
  /** The HTTPS API's origin, e.g. https://127.0.0.1:8765, unless the server's MEDIA_TOKEN names another. */
  baseUrl: string;
  /** Bytes per HTTP request; 1 MiB by default. */
  chunkBytes?: number;
  /** Keep the encrypted copy of files up to this size once sent or downloaded: the server deletes its own after 30 days. */
  keepUpToBytes?: number;
}

export interface ClientOptions {
  identity: Identity;
  transport: Transport;
  store: ClientStore;
  clientName?: string;
  /** Asked for in HELLO; the server clamps it (SPEC.md §7). */
  keepaliveHintMs?: number;
  backoff?: BackoffOptions;
  /** A connection that stayed up this long resets the backoff (SPEC.md §8). */
  resetBackoffAfterMs?: number;
  /** Extra silence beyond 2 × heartbeat before the server counts as gone. */
  deadPeerSlackMs?: number;
  requestTimeoutMs?: number;
  /** Needed for sending and downloading files. */
  media?: MediaOptions;
  random?: () => number;
  log?: (message: string) => void;
}

/** The server answered a request with ERROR. */
export class ProtocolFailure extends Error {
  constructor(
    readonly code: ProtocolError_Code,
    message: string,
    readonly retryAfterMs: number,
  ) {
    super(message);
    this.name = "ProtocolFailure";
  }
}

/** The connection went away while a request was waiting. */
export class Disconnected extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "Disconnected";
  }
}

const RETRYABLE = new Set([ProtocolError_Code.RATE_LIMITED, ProtocolError_Code.OVERLOADED, ProtocolError_Code.INTERNAL]);
const MAX_RECEIPT_REFS = 256;

const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (byte) => parseInt(byte, 16));
type Queued = { seq: bigint; envelope: Envelope } | "caught-up";

export class NcpClient extends Emitter<ClientEvents> {
  state: ConnectionState = "idle";
  private data!: ClientState;
  private connection: FrameConnection | null = null;
  private running = false;
  private loop: Promise<void> | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (frame: DecodedFrame) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private heartbeatMs = 30_000;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastReceivedAt = 0;
  private lastPingAt = 0;
  private welcome: { serverId: string; heartbeatMs: number; deliveryWindow: number; maxFrameBytes: number } | null = null;
  private activeSince = 0;
  private retryAfterMs = 0;
  private readonly backoff: Backoff;
  private wake: (() => void) | null = null;
  private readonly queue: Queued[] = [];
  private processing = false;
  private flushingOutbox = false;
  private flushingReceipts = false;
  private presenceAccounts: bigint[] = [];
  /** Groups this device has heard of but doesn't know the members of yet. */
  private readonly unknownConversations = new Set<string>();
  /** Watched accounts the server has sent PRESENCE for: it only reports people who share a conversation. */
  private readonly presenceConfirmed = new Set<bigint>();
  private resubscribing = false;
  /** After a delivery couldn't be processed: ignore the rest until reconnecting, so nothing is acked out of order. */
  private dropDeliveries = false;
  /** Who was last reported typing, as `conversation/account`: a message from them ends it (SPEC.md §6). */
  private readonly typists = new Set<string>();
  private e2ee!: E2ee;
  private mediaAbort = new AbortController();
  private uploadLoop: Promise<void> | null = null;
  private mediaTokenCache: { token: string; expiresMs: number; baseUrl: string } | null = null;
  /** Downloads in progress, by partial-file name: a second download of one message waits for the first. */
  private downloads = new Map<string, Promise<unknown>>();

  constructor(private readonly options: ClientOptions) {
    super();
    this.backoff = new Backoff(options.backoff ?? DEFAULT_BACKOFF, options.random);
  }

  get identity(): Identity {
    return this.options.identity;
  }

  private log(message: string): void {
    this.options.log?.(`[client ${this.identity.username}/${this.identity.deviceId}] ${message}`);
  }

  private setState(state: ConnectionState): void {
    if (this.state === state) return;
    this.state = state;
    this.emit("state", state);
  }

  // ---- Lifecycle ----------------------------------------------------------------------

  /** Loads local state and starts connecting (and reconnecting) in the background. */
  async start(): Promise<void> {
    if (this.running) return;
    this.data = await this.options.store.load();
    this.data.crypto ??= emptyCryptoState();
    this.data.uploads ??= [];
    if (this.mediaAbort.signal.aborted) this.mediaAbort = new AbortController();
    this.e2ee = new E2ee(
      this.identity,
      () => this.data.crypto,
      {
        request: (type, message) => this.request(type, message),
        expect: (frame, type) => this.expect(frame, type),
        save: () => this.options.store.save(this.data),
        log: (message) => this.log(message),
      },
      {
        keyChanged: (account) => this.onKeyChanged(account),
        devicesRemoved: (account) => this.onDevicesRemoved(account),
        nameOf: (account) => this.username(account) ?? `account ${account}`,
      },
    );
    this.e2ee.importSeed(this.identity.seedKeys);
    this.running = true;
    this.loop = this.run();
    this.runUploads(); // files that were uploading when the client stopped carry on
  }

  /** Says goodbye, closes the connection, and stops reconnecting. */
  async stop(): Promise<void> {
    if (!this.running && !this.loop) return;
    this.running = false;
    if (this.connection && this.state === "active") this.send(FrameType.BYE, { reason: Bye_Reason.CLIENT_QUIT, message: "bye" });
    this.connection?.close();
    this.wake?.();
    this.mediaAbort.abort(new Error("the client stopped"));
    await this.loop;
    await this.uploadLoop;
    this.loop = null;
    if (this.state !== "replaced" && this.state !== "rejected") this.setState("stopped");
  }

  /** Resolves once this client is ACTIVE (connected and authenticated). */
  async whenActive(): Promise<void> {
    if (this.state !== "active") await this.once("state", (state) => state === "active");
  }

  private async run(): Promise<void> {
    while (this.running) {
      let activeSince = 0;
      try {
        activeSince = await this.connectOnce();
      } catch (error) {
        this.log(`connect failed: ${(error as Error).message}`);
      }
      if (!this.running) break;
      if (activeSince && Date.now() - activeSince >= (this.options.resetBackoffAfterMs ?? 60_000)) this.backoff.reset();
      const delay = this.backoff.next(this.retryAfterMs);
      this.retryAfterMs = 0;
      this.setState("offline");
      this.log(`reconnecting in ${delay} ms`);
      await this.sleep(delay);
    }
  }

  /** One connection, from connect to close. Returns when it became ACTIVE (0 if it never did). */
  private async connectOnce(): Promise<number> {
    this.setState("connecting");
    let markClosed!: (reason: string) => void;
    const closed = new Promise<string>((resolve) => (markClosed = resolve));
    const connection = await this.options.transport({
      onFrame: (frame) => this.onFrame(frame),
      onClose: (reason) => {
        this.failPending(new Disconnected(reason));
        markClosed(reason);
      },
    });
    this.connection = connection;
    this.lastReceivedAt = Date.now();
    this.dropDeliveries = false;
    let activeSince = 0;
    try {
      if (!this.running) throw new Disconnected("stopped");
      this.setState("authenticating");
      const welcome = this.expect(
        await this.request(FrameType.HELLO, { versions: [2], clientName: this.options.clientName ?? "ncp-client", keepaliveHintMs: this.options.keepaliveHintMs ?? 0 }),
        FrameType.WELCOME,
      );
      this.heartbeatMs = welcome.heartbeatMs;
      this.welcome = { serverId: welcome.serverId, heartbeatMs: welcome.heartbeatMs, deliveryWindow: welcome.deliveryWindow, maxFrameBytes: welcome.maxFrameBytes };
      const signature = signAuthChallenge(this.identity, welcome.serverNonce);
      const ok = this.expect(await this.request(FrameType.AUTH, { accountId: this.identity.accountId, deviceId: this.identity.deviceId, signature }), FrameType.AUTH_OK);
      activeSince = Date.now();
      this.activeSince = activeSince;
      this.setState("active");
      this.log(`active over ${connection.description}; ${ok.inboxBacklog} waiting`);
      this.startHeartbeat();
      void this.afterConnect(ok.oneTimePrekeys);
    } catch (error) {
      if (error instanceof ProtocolFailure && (error.code === ProtocolError_Code.AUTH_FAILED || error.code === ProtocolError_Code.UNSUPPORTED_VERSION)) {
        this.log(`rejected: ${error.message}`);
        this.running = false;
        this.setState("rejected");
      } else if (!(error instanceof Disconnected)) {
        this.log(`handshake failed: ${(error as Error).message}`);
      }
      connection.close();
    }
    const reason = await closed;
    this.stopHeartbeat();
    this.connection = null;
    this.log(`connection closed: ${reason}`);
    return activeSince;
  }

  private async afterConnect(oneTimePrekeys: number): Promise<void> {
    await this.e2ee.replenish(oneTimePrekeys).catch((error) => this.log(`prekey upload failed: ${(error as Error).message}`));
    if (this.presenceAccounts.length) await this.subscribePresence().catch(() => {});
    void this.flushOutbox();
    void this.flushReceipts();
    for (const [id, conversation] of Object.entries(this.data.conversations)) {
      if (conversation.kind === "group" && !conversation.members?.length && !conversation.left) this.unknownConversations.add(id);
    }
    await this.listConversations();
    await this.fetchUnknownConversations();
    void this.fetchUnknownProfiles();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        resolve();
      }
      this.wake = done;
    });
  }

  // ---- Frames -------------------------------------------------------------------------

  private send<T extends FrameType>(type: T, message: PayloadInit<T>, id = 0): void {
    this.connection?.send(encodeMessage(type, message, id));
  }

  /** Sends a request and resolves with the frame that answers it (an ERROR included). */
  private request<T extends FrameType>(type: T, message: PayloadInit<T>): Promise<DecodedFrame> {
    const connection = this.connection;
    if (!connection) return Promise.reject(new Disconnected("not connected"));
    const id = this.nextId++;
    if (this.nextId > 0xffffffff) this.nextId = 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Disconnected(`request ${id} timed out`));
      }, this.options.requestTimeoutMs ?? 15_000);
      this.pending.set(id, { resolve, reject, timer });
      connection.send(encodeMessage(type, message, id));
    });
  }

  /** Narrows a response, turning ERROR into a thrown ProtocolFailure. */
  private expect<T extends FrameType>(frame: DecodedFrame, type: T): PayloadOf<T> {
    if (frame.type === FrameType.ERROR) throw new ProtocolFailure(frame.message.code, frame.message.message, frame.message.retryAfterMs);
    if (frame.type !== type) throw new Error(`expected frame type ${type}, got ${frame.type}`);
    return frame.message as PayloadOf<T>;
  }

  private failPending(error: Error): void {
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
      this.pending.delete(id);
    }
  }

  private onFrame(frame: Frame): void {
    this.lastReceivedAt = Date.now();
    let decoded: DecodedFrame | undefined;
    try {
      decoded = decodeFrame(frame);
    } catch {
      this.connection?.close(); // a stream that can't be decoded can't be trusted
      return;
    }
    if (!decoded) return; // a push this version doesn't know: ignore (SPEC.md §3)
    if (decoded.id !== 0) {
      const waiter = this.pending.get(decoded.id);
      if (waiter) {
        this.pending.delete(decoded.id);
        clearTimeout(waiter.timer);
        waiter.resolve(decoded);
        return;
      }
    }
    switch (decoded.type) {
      case FrameType.PING:
        return this.send(FrameType.PONG, { nonce: decoded.message.nonce }, decoded.id);
      case FrameType.DELIVER:
        if (this.dropDeliveries) return;
        if (decoded.message.envelope) this.queue.push({ seq: decoded.message.seq, envelope: decoded.message.envelope });
        return void this.processQueue();
      case FrameType.CAUGHT_UP:
        this.queue.push("caught-up");
        return void this.processQueue();
      case FrameType.PRESENCE:
        this.presenceConfirmed.add(decoded.message.accountId);
        return this.emit("presence", { accountId: decoded.message.accountId, online: decoded.message.online, lastSeenMs: Number(decoded.message.lastSeenMs) });
      case FrameType.TYPING_NOTICE: {
        const { accountId, active } = decoded.message;
        const conversationId = toHex(decoded.message.conversationId);
        if (active) this.typists.add(`${conversationId}/${accountId}`);
        else this.typists.delete(`${conversationId}/${accountId}`);
        return this.emit("typing", { conversationId, accountId, active });
      }
      case FrameType.BYE:
        this.log(`server said BYE (${Bye_Reason[decoded.message.reason]}): ${decoded.message.message}`);
        if (decoded.message.reason === Bye_Reason.REPLACED) {
          this.running = false;
          this.setState("replaced");
        }
        if (decoded.message.reason === Bye_Reason.DEVICE_REVOKED) {
          this.running = false;
          this.setState("revoked");
        }
        this.retryAfterMs = Math.max(this.retryAfterMs, decoded.message.retryAfterMs);
        return;
      case FrameType.ERROR:
        return this.log(`server error: ${decoded.message.message}`);
    }
  }

  // ---- Heartbeats (SPEC.md §7) ------------------------------------------------------------

  private startHeartbeat(): void {
    const slack = this.options.deadPeerSlackMs ?? 5_000;
    const tick = Math.max(25, Math.min(this.heartbeatMs / 2, 5_000));
    this.heartbeatTimer = setInterval(() => {
      const idle = Date.now() - this.lastReceivedAt;
      if (idle >= 2 * this.heartbeatMs + slack) {
        this.log(`server silent for ${idle} ms: reconnecting`);
        this.connection?.close();
      } else if (idle >= this.heartbeatMs && this.lastPingAt <= this.lastReceivedAt) {
        this.lastPingAt = Date.now();
        this.send(FrameType.PING, { nonce: crypto.getRandomValues(new Uint8Array(8)) });
      }
    }, tick);
  }

  /**
   * The app came back to the foreground, or the network changed: find out now
   * whether the connection still works, instead of waiting for a heartbeat or
   * the rest of a backoff. A phone freezes apps in the background, and their
   * sockets die without either end being told.
   */
  checkConnection(timeoutMs = 4_000): void {
    if (this.state === "offline") {
      this.backoff.reset();
      return void this.wake?.();
    }
    const connection = this.connection;
    if (this.state !== "active" || !connection) return;
    const askedAt = Date.now();
    this.lastPingAt = askedAt;
    this.send(FrameType.PING, { nonce: crypto.getRandomValues(new Uint8Array(8)) });
    setTimeout(() => {
      if (this.connection !== connection || this.lastReceivedAt >= askedAt) return;
      this.log("no answer after waking up: reconnecting");
      this.backoff.reset();
      connection.close();
    }, timeoutMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  // ---- Receiving (SPEC.md §5.3) -----------------------------------------------------------

  /**
   * Applies queued deliveries in order. Each batch is saved before it's
   * acknowledged: that's the "durably processed" rule that lets the server
   * delete its copy safely.
   */
  private async processQueue(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.queue.length) {
        const batch = this.queue.splice(0);
        const events: (() => void)[] = [];
        let highest = BigInt(this.data.highWaterSeq);
        let sawDeliveries = false;
        let changed = false;
        let caughtUp = false;
        let failed = false;
        for (const item of batch) {
          if (item === "caught-up") {
            caughtUp = true;
            continue;
          }
          sawDeliveries = true;
          if (item.seq <= highest) continue; // redelivered after a lost ack: already stored
          try {
            await this.apply(item.envelope, events);
          } catch (error) {
            // Not the message's fault (a lookup failed, the connection dropped):
            // keep what's done, and get the rest again after reconnecting.
            this.log(`couldn't process delivery ${item.seq} yet (${(error as Error).message}); reconnecting`);
            failed = true;
            break;
          }
          highest = item.seq;
          changed = true;
        }
        if (failed) {
          this.dropDeliveries = true;
          this.queue.length = 0;
        }
        if (changed) {
          this.data.highWaterSeq = highest.toString();
          await this.options.store.save(this.data);
        }
        if (sawDeliveries) this.send(FrameType.DELIVER_ACK, { upToSeq: highest });
        // Name new senders before announcing their messages (one round trip,
        // after the ack, so delivery itself isn't held up).
        if (changed) {
          await this.fetchUnknownConversations();
          await this.fetchUnknownProfiles();
        }
        for (const event of events) event();
        if (caughtUp && !failed) this.emit("caughtUp");
        if (changed) void this.flushReceipts();
        if (failed) this.connection?.close();
      }
    } catch (error) {
      this.emit("error", error as Error);
    } finally {
      this.processing = false;
    }
  }

  /**
   * Applies one delivered envelope to local state, decrypting it first. A
   * message that can't be decrypted or trusted is kept as a placeholder saying
   * why. Throws only for passing problems (a lookup failed), so the delivery
   * is retried.
   */
  private async apply(envelope: Envelope, events: (() => void)[]): Promise<void> {
    const me = this.identity.accountId;
    const conversationId = toHex(envelope.conversationId);
    const sender = envelope.senderAccount;

    if (envelope.kind === Kind.MESSAGE && envelope.body.case === "ciphertext") {
      const msgId = toHex(envelope.msgId);
      const existing = this.data.conversations[conversationId];
      // Already stored. (A replayed copy couldn't be decrypted anyway: its message key is gone.)
      if (existing?.messages.some((m) => m.msgId === msgId && m.senderAccount === sender.toString())) return;

      // Pairwise (direct) or sender key (group)? A direct conversation's id is derived from the two accounts.
      const directWithSender = sender !== me && toHex(directConversationId(me, sender)) === conversationId;
      let kind: "direct" | "group" | "unknown";
      if (directWithSender) kind = "direct";
      else if (existing) kind = existing.kind === "group" ? "group" : "direct";
      else if (envelope.keyDistribution.length || sender !== me) kind = "group";
      else kind = "unknown"; // a copy from another of this account's devices, of a conversation new to this one

      let content: Content | undefined;
      let failure: string | undefined;
      try {
        let plaintext: Uint8Array;
        if (kind === "group") plaintext = await this.e2ee.decryptGroup(envelope, envelope.body.value);
        else if (kind === "direct") plaintext = await this.e2ee.decryptDirect(envelope, envelope.body.value);
        else {
          try {
            plaintext = await this.e2ee.decryptDirect(envelope, envelope.body.value);
            kind = "direct";
          } catch (error) {
            if (!(error instanceof Undecryptable)) throw error;
            plaintext = await this.e2ee.decryptGroup(envelope, envelope.body.value);
            kind = "group";
          }
        }
        try {
          content = fromBinary(ContentSchema, plaintext);
        } catch {
          throw new Undecryptable("the decrypted content isn't valid");
        }
      } catch (error) {
        if (!(error instanceof Undecryptable)) throw error;
        failure = error.message;
        this.log(`couldn't decrypt ${msgId} from ${sender}/${envelope.senderDevice}: ${failure}`);
      }
      if (content && content.body.case !== "text" && content.body.case !== "attachment") return; // a content type this version doesn't know
      let attachment: AttachmentInfo | undefined;
      if (content?.body.case === "attachment") {
        attachment = attachmentInfo(content.body.value);
        if (!attachment) {
          failure = "the attachment isn't valid";
          content = undefined;
        }
      }

      const candidate = sender === me ? (content?.syncPeerAccount ?? 0n) : sender;
      const direct = kind !== "group" && candidate !== 0n && toHex(directConversationId(me, candidate)) === conversationId;
      const peer = direct ? candidate : 0n;
      const conversation = kind === "group" ? this.groupFor(conversationId) : direct ? this.conversationFor(conversationId, peer) : existing;
      if (!conversation) return this.log(`dropped ${msgId} from ${sender}/${envelope.senderDevice}: no conversation to put it in`);
      const outgoing = sender === me;
      const message: StoredMessage = {
        msgId,
        conversationId,
        senderAccount: sender.toString(),
        senderDevice: envelope.senderDevice,
        text: content?.body.case === "text" ? content.body.value : content?.body.case === "attachment" ? content.body.value.caption : "",
        direction: outgoing ? "out" : "in",
        time: Number(envelope.serverTimeMs),
        convSeq: envelope.convSeq.toString(),
        ...(failure ? { undecryptable: failure } : {}),
        ...(attachment ? { attachment } : {}),
        ...(outgoing ? { status: "sent" as const, deliveredTo: [], readBy: [] } : { read: false }),
      };
      conversation.messages.push(message);
      conversation.messages.sort(compareSeq);
      // Their "stopped typing" notice may have been dropped: the relay passes on one a second at most.
      if (this.typists.delete(`${conversationId}/${sender}`)) events.push(() => this.emit("typing", { conversationId, accountId: sender, active: false }));
      events.push(() => this.emit("message", message));
      if (peer) events.push(() => this.refreshPresenceFor(peer));
      // "Delivered" means this device has it readable; an undecryptable placeholder doesn't count.
      if (!outgoing && !failure) this.queueReceipt(conversationId, "delivered", [{ senderAccount: sender.toString(), msgId }]);
      return;
    }

    if (envelope.kind === Kind.SYSTEM && envelope.body.case === "linkRequest") {
      if (!this.identity.primary) return;
      const request = this.e2ee.addLinkRequest(envelope.body.value);
      events.push(() => this.emit("linkRequest", request));
      return;
    }

    if (envelope.kind === Kind.SYSTEM && envelope.body.case === "system") {
      const conversation = this.groupFor(conversationId);
      const msgId = toHex(envelope.msgId);
      if (conversation.messages.some((m) => m.direction === "system" && m.msgId === msgId)) return;
      const system = this.applyNotice(conversationId, conversation, envelope.body.value);
      if (!system) return;
      const entry: StoredMessage = {
        msgId,
        conversationId,
        senderAccount: system.actor,
        senderDevice: envelope.senderDevice,
        text: "",
        direction: "system",
        time: Number(envelope.serverTimeMs),
        convSeq: envelope.convSeq.toString(),
        system,
      };
      conversation.messages.push(entry);
      conversation.messages.sort(compareSeq);
      events.push(() => {
        this.emit("message", entry);
        this.emit("conversation", conversationId);
      });
      return;
    }

    if (envelope.kind === Kind.RECEIPT && envelope.body.case === "receiptSummary") {
      // Group receipts arrive as counts (SPEC.md §5.6): ✓✓ once everyone has it, read once everyone has read it.
      const conversation = this.data.conversations[conversationId];
      if (!conversation) return;
      for (const counts of envelope.body.value.messages) {
        const id = toHex(counts.msgId);
        const message = conversation.messages.find((m) => m.direction === "out" && m.msgId === id);
        if (!message) continue;
        message.recipients = counts.recipients;
        message.deliveredCount = counts.delivered;
        message.readCount = counts.read;
        if (counts.recipients > 0 && counts.read >= counts.recipients) message.status = "read";
        else if (counts.recipients > 0 && counts.delivered >= counts.recipients) message.status = "delivered";
        else if (message.status === "pending") message.status = "sent";
        events.push(() => this.emit("updated", message));
      }
      return;
    }

    if (envelope.kind === Kind.RECEIPT && envelope.body.case === "receipt") {
      const receipt = envelope.body.value;
      const conversation = this.data.conversations[conversationId];
      if (!conversation) return;
      const ids = new Set(receipt.msgIds.map(toHex));
      if (receipt.readerAccount === me) {
        // Read on another of this account's devices: mark it read here too.
        for (const message of conversation.messages) {
          if (message.direction === "in" && ids.has(message.msgId) && !message.read) {
            message.read = true;
            events.push(() => this.emit("updated", message));
          }
        }
        return;
      }
      const reader = receipt.readerAccount.toString();
      for (const message of conversation.messages) {
        if (message.direction !== "out" || !ids.has(message.msgId)) continue;
        if (!message.deliveredTo!.includes(reader)) message.deliveredTo!.push(reader);
        if (receipt.type === ReceiptType.READ && !message.readBy!.includes(reader)) message.readBy!.push(reader);
        message.status = message.readBy!.length ? "read" : "delivered";
        events.push(() => this.emit("updated", message));
      }
    }
  }

  private conversationFor(conversationId: string, peer: bigint): ConversationState {
    const existing = this.data.conversations[conversationId];
    if (existing) {
      if (!existing.peerAccount && peer) existing.peerAccount = peer.toString();
      return existing;
    }
    const created: ConversationState = { kind: "direct", peerAccount: peer ? peer.toString() : "", messages: [] };
    this.data.conversations[conversationId] = created;
    return created;
  }

  /** A group conversation; one heard of for the first time is looked up (CONVERSATIONS_GET) before its events are announced. */
  private groupFor(conversationId: string): ConversationState {
    const existing = this.data.conversations[conversationId];
    if (existing) return existing;
    const created: ConversationState = { kind: "group", peerAccount: "", members: [], messages: [] };
    this.data.conversations[conversationId] = created;
    this.unknownConversations.add(conversationId);
    return created;
  }

  /** Applies a SYSTEM notice's delta to the local member list. */
  private applyNotice(conversationId: string, conversation: ConversationState, notice: Extract<Envelope["body"], { case: "system" }>["value"]): SystemEvent | null {
    const me = this.identity.accountId.toString();
    const actor = notice.actorAccount.toString();
    const accounts = notice.accounts.map(String);
    conversation.kind = "group";
    const members = (conversation.members ??= []);
    const add = (ids: string[], role: Member["role"]) => {
      for (const id of ids) if (!members.some((m) => m.accountId === id)) members.push({ accountId: id, role });
    };
    const remove = (ids: string[]) => (conversation.members = members.filter((m) => !ids.includes(m.accountId)));
    const setRole = (ids: string[], role: Member["role"]) => {
      for (const member of members) if (ids.includes(member.accountId)) member.role = role;
    };
    switch (notice.event) {
      case SystemNotice_Event.GROUP_CREATED:
        conversation.title = notice.title;
        add([actor], "admin");
        add(accounts, "member");
        conversation.left = false;
        this.unknownConversations.delete(conversationId); // the creation notice is the whole picture
        return { event: "created", actor, accounts, title: notice.title };
      case SystemNotice_Event.MEMBERS_ADDED:
        add(accounts, "member");
        if (accounts.includes(me)) conversation.left = false;
        return { event: "added", actor, accounts };
      case SystemNotice_Event.MEMBERS_REMOVED:
        remove(accounts);
        if (accounts.includes(me)) conversation.left = true;
        // Whoever left mustn't read what follows: this device's next message uses a new sender key.
        if (accounts.includes(me)) this.e2ee.forgetGroup(conversationId);
        else this.e2ee.rotateSenderKey(conversationId);
        return { event: "removed", actor, accounts };
      case SystemNotice_Event.MEMBER_LEFT:
        remove([actor]);
        if (actor === me) conversation.left = true;
        if (actor === me) this.e2ee.forgetGroup(conversationId);
        else this.e2ee.rotateSenderKey(conversationId);
        return { event: "left", actor, accounts: [] };
      case SystemNotice_Event.ADMINS_ADDED:
        setRole(accounts, "admin");
        return { event: "promoted", actor, accounts };
      case SystemNotice_Event.ADMINS_REMOVED:
        setRole(accounts, "member");
        return { event: "demoted", actor, accounts };
      case SystemNotice_Event.TITLE_CHANGED:
        conversation.title = notice.title;
        return { event: "renamed", actor, accounts: [], title: notice.title };
      default:
        return null;
    }
  }

  /** Replaces a conversation's details with the server's (CONVERSATION / CONVERSATIONS). */
  private applyConversation(record: PayloadOf<typeof FrameType.CONVERSATION>): string {
    const id = toHex(record.conversationId);
    const me = this.identity.accountId.toString();
    const kind = record.kind === ConversationKind.GROUP ? "group" : "direct";
    const members: Member[] = record.members.map((m) => ({ accountId: m.accountId.toString(), role: m.role === Role.ADMIN ? "admin" : "member" }));
    const peer = kind === "direct" ? (members.find((m) => m.accountId !== me)?.accountId ?? "") : "";
    const conversation = (this.data.conversations[id] ??= { kind, peerAccount: peer, messages: [] });
    Object.assign(conversation, { kind, title: record.title, members, left: !members.some((m) => m.accountId === me) });
    if (peer) conversation.peerAccount = peer;
    this.unknownConversations.delete(id);
    return id;
  }

  /**
   * A device that joined an existing account (linked, or recovering it) starts
   * with no conversations, but the account has a place in some: asks for all of
   * them once, so its groups and chats are there before anyone writes in them.
   */
  private async listConversations(): Promise<void> {
    if (this.identity.deviceId === 1 || this.data.conversationsListed || this.state !== "active") return;
    try {
      const reply = this.expect(await this.request(FrameType.CONVERSATIONS_GET, { conversationIds: [] }), FrameType.CONVERSATIONS);
      const ids = reply.conversations.map((record) => this.applyConversation(record));
      this.data.conversationsListed = true;
      await this.options.store.save(this.data);
      for (const id of ids) this.emit("conversation", id);
    } catch (error) {
      this.log(`couldn't list this account's conversations (${(error as Error).message}); trying again on the next connection`);
    }
  }

  private async fetchUnknownConversations(): Promise<void> {
    if (this.state !== "active" || !this.unknownConversations.size) return;
    const ids = [...this.unknownConversations].slice(0, 64);
    try {
      const reply = this.expect(await this.request(FrameType.CONVERSATIONS_GET, { conversationIds: ids.map(fromHex) }), FrameType.CONVERSATIONS);
      for (const record of reply.conversations) this.applyConversation(record);
      for (const id of ids) this.unknownConversations.delete(id); // not returned: we're not a member (any more)
      await this.options.store.save(this.data);
      for (const id of ids) this.emit("conversation", id);
    } catch {
      // Try again after the next delivery or reconnect.
    }
  }

  // ---- Receipts (SPEC.md §5.4) ------------------------------------------------------------

  private queueReceipt(conversationId: string, type: PendingReceipt["type"], refs: PendingReceipt["refs"]): void {
    const existing = this.data.pendingReceipts.find((item) => item.conversationId === conversationId && item.type === type);
    if (existing) existing.refs.push(...refs);
    else this.data.pendingReceipts.push({ conversationId, type, refs: [...refs] });
  }

  private async flushReceipts(): Promise<void> {
    if (this.flushingReceipts || this.state !== "active") return;
    this.flushingReceipts = true;
    try {
      while (this.state === "active" && this.data.pendingReceipts.length) {
        const item = this.data.pendingReceipts[0];
        const refs = item.refs.slice(0, MAX_RECEIPT_REFS);
        const reply = await this.request(FrameType.RECEIPT, {
          conversationId: fromHex(item.conversationId),
          type: item.type === "read" ? ReceiptType.READ : ReceiptType.DELIVERED,
          refs: refs.map((ref) => ({ senderAccount: BigInt(ref.senderAccount), msgId: fromHex(ref.msgId) })),
        });
        if (reply.type === FrameType.ERROR && RETRYABLE.has(reply.message.code)) {
          await this.sleep(reply.message.retryAfterMs || 1_000);
          continue;
        }
        if (reply.type === FrameType.ERROR) this.log(`receipt dropped: ${reply.message.message}`);
        item.refs.splice(0, refs.length);
        if (item.refs.length === 0) this.data.pendingReceipts.shift();
        await this.options.store.save(this.data);
      }
    } catch (error) {
      if (!(error instanceof Disconnected)) this.emit("error", error as Error);
    } finally {
      this.flushingReceipts = false;
    }
  }

  // ---- Sending (SPEC.md §5.2) -------------------------------------------------------------

  /** Queues a text message to `peer`'s direct conversation. It's sent as soon as the client is connected. */
  async sendText(peer: bigint, text: string): Promise<StoredMessage> {
    const me = this.identity.accountId;
    const conversationId = toHex(directConversationId(me, peer));
    const msgId = toHex(uuidv7());
    const message: StoredMessage = {
      msgId,
      conversationId,
      senderAccount: me.toString(),
      senderDevice: this.identity.deviceId,
      text,
      direction: "out",
      time: Date.now(),
      status: "pending",
      deliveredTo: [],
      readBy: [],
    };
    this.conversationFor(conversationId, peer).messages.push(message);
    this.data.outbox.push({ msgId, conversationId, peerAccount: peer.toString(), text });
    await this.options.store.save(this.data); // a queued message survives a crash
    this.emit("message", message);
    void this.flushOutbox();
    return message;
  }

  /** Queues a text message to any conversation: a group's, or a direct one's. */
  async sendToConversation(conversationId: string, text: string): Promise<StoredMessage> {
    const conversation = this.data.conversations[conversationId];
    if (!conversation) throw new Error("unknown conversation");
    if (conversation.kind !== "group") return this.sendText(BigInt(conversation.peerAccount), text);
    if (conversation.left) throw new SendBlocked("you're not a member of this group any more", "NOT_A_MEMBER");
    const msgId = toHex(uuidv7());
    const message: StoredMessage = {
      msgId,
      conversationId,
      senderAccount: this.identity.accountId.toString(),
      senderDevice: this.identity.deviceId,
      text,
      direction: "out",
      time: Date.now(),
      status: "pending",
      deliveredTo: [],
      readBy: [],
    };
    conversation.messages.push(message);
    this.data.outbox.push({ msgId, conversationId, peerAccount: "", group: true, text });
    await this.options.store.save(this.data);
    this.emit("message", message);
    void this.flushOutbox();
    return message;
  }

  /** Sends queued messages in order, one at a time; stops quietly if the connection drops. */
  private async flushOutbox(): Promise<void> {
    if (this.flushingOutbox || this.state !== "active") return;
    this.flushingOutbox = true;
    try {
      while (this.state === "active" && this.data.outbox.length) {
        const outcome = await this.trySend(this.data.outbox[0]);
        if (outcome === "later") break;
      }
    } catch (error) {
      if (!(error instanceof Disconnected)) this.emit("error", error as Error);
    } finally {
      this.flushingOutbox = false;
    }
  }

  private async trySend(item: OutboxItem): Promise<"done" | "later"> {
    const peer = item.group ? 0n : BigInt(item.peerAccount);
    const msgId = fromHex(item.msgId);
    const conversationId = fromHex(item.conversationId);
    for (let attempt = 0; attempt < 4; attempt++) {
      const refresh = attempt > 0; // after MISMATCHED_DEVICES: fetch fresh device lists (and members)
      let send: PayloadInit<typeof FrameType.SEND>;
      let accepted = () => {};
      try {
        if (item.group) {
          // One ciphertext under this device's sender key; the server fans it out (SPEC.md §5.6, §5.7).
          if (refresh) await this.refreshConversation(item.conversationId);
          const conversation = this.data.conversations[item.conversationId];
          if (!conversation || conversation.left) throw new SendBlocked("you're not a member of this group any more", "NOT_A_MEMBER");
          const members = (conversation.members ?? []).map((member) => BigInt(member.accountId));
          const group = await this.e2ee.encryptGroup(conversationId, msgId, members, this.content(item), refresh);
          send = { msgId, conversationId, kind: Kind.MESSAGE, body: { case: "shared", value: group.shared }, devicesHash: group.devicesHash, keyDistribution: group.keyDistribution };
          accepted = group.accepted;
        } else {
          // One ciphertext per device: the peer's, and this account's other devices (SPEC.md §5.2).
          const entries = await this.e2ee.encryptDirect(peer, conversationId, msgId, this.content(item), this.content(item, peer), refresh);
          send = { msgId, conversationId, kind: Kind.MESSAGE, body: { case: "perDevice", value: { entries } } };
        }
      } catch (error) {
        if (error instanceof SendBlocked) return this.fail(item, error.message, error.code);
        if (error instanceof NotReady) {
          item.notReady = (item.notReady ?? 0) + 1;
          if (item.notReady > 5) return this.fail(item, error.message, "NOT_READY");
          this.log(`${item.msgId}: ${error.message}; trying again shortly`);
          await this.options.store.save(this.data);
          await this.sleep(1_000 * item.notReady);
          return "done"; // stays in the outbox; the loop tries again
        }
        throw error;
      }
      // Write-ahead: the ratchets have moved past these message keys before the
      // ciphertexts leave, so a crash can never reuse a key for another message.
      await this.options.store.save(this.data);
      const reply = await this.request(FrameType.SEND, send);
      if (reply.type === FrameType.SEND_ACK) {
        accepted();
        this.settle(item, (message) => {
          if (message.status === "pending") message.status = "sent";
          message.convSeq = reply.message.convSeq.toString();
          message.time = Number(reply.message.serverTimeMs);
        });
        await this.options.store.save(this.data);
        if (peer) this.refreshPresenceFor(peer);
        return "done";
      }
      if (reply.type !== FrameType.ERROR) throw new Error(`unexpected reply to SEND: ${reply.type}`);
      if (reply.message.code === ProtocolError_Code.MISMATCHED_DEVICES) continue; // refresh device lists, retry the same msg_id
      if (RETRYABLE.has(reply.message.code)) {
        await this.sleep(reply.message.retryAfterMs || 1_000);
        return "done"; // stays in the outbox; the loop tries again
      }
      return this.fail(item, reply.message.message, ProtocolError_Code[reply.message.code]);
    }
    this.log(`device list kept changing for ${item.msgId}; will retry later`);
    return "later";
  }

  private async fail(item: OutboxItem, reason: string, code: string): Promise<"done"> {
    this.log(`${item.msgId} failed: ${reason}`);
    this.settle(item, (message) => {
      message.status = "failed";
      message.error = reason;
      message.errorCode = code;
      message.afterSeq = lastSeq(this.data.conversations[item.conversationId].messages);
    });
    await this.options.store.save(this.data);
    return "done";
  }

  /** Removes an item from the outbox and updates its message. */
  private settle(item: OutboxItem, change: (message: StoredMessage) => void): void {
    this.data.outbox = this.data.outbox.filter((queued) => queued.msgId !== item.msgId);
    const message = this.data.conversations[item.conversationId]?.messages.find((m) => m.msgId === item.msgId && m.direction === "out");
    if (!message) return;
    change(message);
    this.data.conversations[item.conversationId].messages.sort(compareSeq);
    this.emit("updated", message);
  }

  /** The plaintext that gets encrypted: a Content message (with the peer, in the copies for this account's other devices). */
  private content(item: OutboxItem, syncPeer?: bigint): Uint8Array {
    const file = item.attachment;
    const body = file?.mediaId
      ? {
          case: "attachment" as const,
          value: {
            mediaId: fromHex(file.mediaId),
            key: fromHex(file.key),
            digest: fromHex(file.digest),
            size: BigInt(file.size),
            contentType: file.contentType,
            fileName: file.fileName,
            caption: item.text,
          },
        }
      : { case: "text" as const, value: item.text };
    return toBinary(ContentSchema, create(ContentSchema, { body, syncPeerAccount: syncPeer ?? 0n }));
  }

  /** Re-reads a conversation's members from the server (after MISMATCHED_DEVICES on a group send). */
  private async refreshConversation(conversationId: string): Promise<void> {
    const reply = this.expect(await this.request(FrameType.CONVERSATIONS_GET, { conversationIds: [fromHex(conversationId)] }), FrameType.CONVERSATIONS);
    if (reply.conversations.length) this.applyConversation(reply.conversations[0]);
    else if (this.data.conversations[conversationId]) this.data.conversations[conversationId].left = true;
  }

  // ---- Files (SPEC.md §5.9) ------------------------------------------------------------------

  private get media(): MediaOptions {
    if (!this.options.media) throw new Error("this client has no media service configured");
    return this.options.media;
  }

  /**
   * Sends a file to a person (`peer`) or a conversation. The file is encrypted
   * here under a new key into local storage, its blob uploaded over HTTPS in
   * resumable chunks, and only then is the message sent: the blob's id, key
   * and digest, end-to-end encrypted like any message. Text sent meanwhile
   * goes ahead of it.
   */
  async sendFile(to: { peer: bigint } | { conversationId: string }, source: BlobSource, details: { fileName: string; contentType?: string; caption?: string }): Promise<StoredMessage> {
    const media = this.media;
    let peer = 0n;
    let conversationId: string;
    let conversation: ConversationState;
    if ("peer" in to) {
      peer = to.peer;
      conversationId = toHex(directConversationId(this.identity.accountId, peer));
      conversation = this.conversationFor(conversationId, peer);
    } else {
      conversationId = to.conversationId;
      conversation = this.data.conversations[conversationId];
      if (!conversation) throw new Error("unknown conversation");
      if (conversation.kind === "group" && conversation.left) throw new SendBlocked("you're not a member of this group any more", "NOT_A_MEMBER");
      if (conversation.kind === "direct") peer = BigInt(conversation.peerAccount);
    }
    const msgId = toHex(uuidv7());
    const staged = `up-${msgId}`;
    await media.files.remove(staged);
    const blob = await encryptBlob(source, (chunk) => media.files.append(staged, chunk));
    const message: StoredMessage = {
      msgId,
      conversationId,
      senderAccount: this.identity.accountId.toString(),
      senderDevice: this.identity.deviceId,
      text: details.caption ?? "",
      direction: "out",
      time: Date.now(),
      status: "pending",
      deliveredTo: [],
      readBy: [],
      attachment: {
        fileName: details.fileName.slice(0, 255),
        contentType: details.contentType || "application/octet-stream",
        size: blob.size,
        ciphertextSize: blob.ciphertextSize,
        key: toHex(blob.key),
        digest: toHex(blob.digest),
        uploaded: 0,
      },
    };
    conversation.messages.push(message);
    this.data.uploads.push({ msgId, conversationId, peerAccount: peer ? peer.toString() : "", ...(peer ? {} : { group: true }) });
    await this.options.store.save(this.data); // the file, encrypted, and its place in the queue survive a crash
    this.emit("message", message);
    this.runUploads();
    return message;
  }

  /** Uploads queued files one at a time, beside the outbox rather than in front of it. */
  private runUploads(): void {
    if (this.uploadLoop || !this.running || !this.options.media || !this.data.uploads.length) return;
    this.uploadLoop = this.uploadAll().finally(() => (this.uploadLoop = null));
  }

  private async uploadAll(): Promise<void> {
    const media = this.media;
    const signal = this.mediaAbort.signal;
    while (this.running && this.data.uploads.length) {
      const job = this.data.uploads[0];
      const message = this.data.conversations[job.conversationId]?.messages.find((m) => m.msgId === job.msgId && m.direction === "out");
      const staged = `up-${job.msgId}`;
      try {
        const attachment = message?.attachment;
        if (!message || !attachment) throw new MediaFailure("the message for this upload is gone", "GONE");
        const state: UploadState = { location: job.location, length: attachment.ciphertextSize, digest: fromHex(attachment.digest) };
        const mediaId = await uploadBlob({
          http: media.http,
          chunkBytes: media.chunkBytes,
          backoff: this.options.backoff,
          signal,
          log: (line) => this.log(line),
          baseUrl: this.mediaBase(),
          token: (refresh) => this.mediaToken(refresh, signal),
          read: async (offset, length) => {
            try {
              return await media.files.read(staged, offset, length);
            } catch (error) {
              throw new MediaFailure(`the encrypted copy of the file is missing (${(error as Error).message})`, "NO_LOCAL_COPY");
            }
          },
          state,
          save: async () => {
            job.location = state.location;
            await this.options.store.save(this.data);
          },
          onProgress: (done, total) => {
            attachment.uploaded = done;
            this.emit("transfer", { conversationId: job.conversationId, msgId: job.msgId, direction: "up", done, total });
          },
        });
        attachment.mediaId = toHex(mediaId);
        delete attachment.uploaded;
        this.data.uploads.shift();
        this.data.outbox.push({ msgId: job.msgId, conversationId: job.conversationId, peerAccount: job.peerAccount, group: job.group, text: message.text, attachment: { ...attachment } });
        await this.options.store.save(this.data);
        if (!this.keeps(attachment)) await media.files.remove(staged);
        this.emit("updated", message);
        void this.flushOutbox();
      } catch (error) {
        if (signal.aborted) return; // stopped: the upload resumes from the server's offset next time
        this.log(`upload of ${job.msgId} failed: ${(error as Error).message}`);
        this.data.uploads.shift();
        if (message) {
          message.status = "failed";
          message.error = (error as Error).message;
          if (error instanceof MediaFailure) message.errorCode = error.code;
          delete message.attachment?.uploaded;
          const { messages } = this.data.conversations[job.conversationId];
          message.afterSeq = lastSeq(messages);
          messages.sort(compareSeq);
        }
        await this.options.store.save(this.data);
        await media.files.remove(staged);
        if (message) this.emit("updated", message);
      }
    }
  }

  /**
   * A media token, from the real-time channel: the authenticated connection
   * is what vouches for this device to the media service. Cached until close
   * to expiry, so uploads go on even while the connection is down.
   */
  private async mediaToken(refresh: boolean, signal: AbortSignal): Promise<string> {
    const cached = this.mediaTokenCache;
    if (cached && !refresh && cached.expiresMs - Date.now() > 60_000) return cached.token;
    while (this.state !== "active") {
      signal.throwIfAborted();
      await Promise.race([this.whenActive(), new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
    }
    const reply = this.expect(await this.request(FrameType.MEDIA_TOKEN_GET, {}), FrameType.MEDIA_TOKEN);
    this.mediaTokenCache = { token: reply.token, expiresMs: Number(reply.expiresMs), baseUrl: reply.baseUrl };
    return reply.token;
  }

  private mediaBase(): string {
    return this.mediaTokenCache?.baseUrl || this.media.baseUrl;
  }

  private keeps(attachment: AttachmentInfo): boolean {
    return attachment.ciphertextSize <= (this.media.keepUpToBytes ?? 0);
  }

  /**
   * Downloads a file from a message, checks the blob against its digest, and
   * decrypts it, handing the file's bytes to `write` in order. A download that
   * fails part-way continues from where it stopped when tried again.
   */
  async downloadAttachment(conversationId: string, msgId: string, write: (chunk: Uint8Array) => Promise<void>): Promise<StoredMessage> {
    const message = this.data.conversations[conversationId]?.messages.find((m) => m.msgId === msgId && m.attachment);
    if (!message?.attachment?.mediaId) throw new Error("there's no file to download in that message");
    // Two downloads of one message would share its partial copy, and the first to finish would delete it
    // under the other: run them one after another.
    let name = `down-${message.senderAccount}-${msgId}`;
    // Sent from this device, and kept: its own encrypted copy is the same blob.
    if (message.direction === "out" && (await this.media.files.size(`up-${msgId}`)) === message.attachment.ciphertextSize) name = `up-${msgId}`;
    const previous = this.downloads.get(name) ?? Promise.resolve();
    const download = previous.catch(() => {}).then(() => this.downloadOnce(conversationId, message, name, write));
    this.downloads.set(name, download);
    try {
      return await download;
    } finally {
      if (this.downloads.get(name) === download) this.downloads.delete(name);
    }
  }

  private async downloadOnce(conversationId: string, message: StoredMessage, name: string, write: (chunk: Uint8Array) => Promise<void>): Promise<StoredMessage> {
    const media = this.media;
    const msgId = message.msgId;
    const attachment = message.attachment!;
    await downloadBlob({
      http: media.http,
      chunkBytes: media.chunkBytes,
      backoff: this.options.backoff,
      signal: this.mediaAbort.signal,
      log: (line) => this.log(line),
      url: mediaUrl(this.mediaBase(), fromHex(attachment.mediaId!)),
      files: media.files,
      name,
      length: attachment.ciphertextSize,
      digest: fromHex(attachment.digest),
      onProgress: (done, total) => this.emit("transfer", { conversationId, msgId, direction: "down", done, total }),
    });
    let writing = false;
    try {
      await decryptBlob((offset, length) => media.files.read(name, offset, length), fromHex(attachment.key), attachment.size, async (chunk) => {
        writing = true;
        await write(chunk);
        writing = false;
      });
    } catch (error) {
      if (writing) throw error; // the destination failed, not the file
      await media.files.remove(name);
      throw new MediaFailure(`the file doesn't decrypt: ${(error as Error).message}`, "CORRUPT");
    }
    if (!this.keeps(attachment)) await media.files.remove(name);
    attachment.downloaded = true;
    await this.options.store.save(this.data);
    this.emit("updated", message);
    return message;
  }

  // ---- Backups (SPEC.md §5.11) ---------------------------------------------------------------

  private async backupKey(): Promise<Uint8Array> {
    if (!this.data.backupKey) {
      const { key } = this.expect(await this.request(FrameType.BACKUP_KEY_GET, {}), FrameType.BACKUP_KEY);
      if (key.length !== 32) throw new Error("the server sent a bad backup key");
      this.data.backupKey = toHex(key);
      await this.options.store.save(this.data);
    }
    return fromHex(this.data.backupKey);
  }

  /** This device's history as an encrypted file. Needs a connection only the first time, to get the key. */
  async createBackup(): Promise<Uint8Array> {
    return sealBackup(await this.backupKey(), this.identity.accountId, this.data);
  }

  /** Adds the messages in a backup of this account to this device's history. Resolves to how many were new. */
  async restoreBackup(file: Uint8Array): Promise<number> {
    const history = await openBackup(await this.backupKey(), this.identity.accountId, file);
    // Which groups this account is still in: the server knows, the backup may be out of date.
    const ids = Object.entries(history.conversations).filter(([id, saved]) => saved.kind === "group" && !this.data.conversations[id]).map(([id]) => id);
    const current = new Set<string>();
    for (let i = 0; i < ids.length; i += 64) {
      const reply = this.expect(await this.request(FrameType.CONVERSATIONS_GET, { conversationIds: ids.slice(i, i + 64).map(fromHex) }), FrameType.CONVERSATIONS);
      for (const record of reply.conversations) current.add(this.applyConversation(record));
    }
    const added = mergeHistory(this.data, history, (id) => current.has(id));
    await this.options.store.save(this.data);
    this.emit("profiles");
    for (const id of Object.keys(history.conversations)) this.emit("conversation", id);
    return added;
  }

  /** Files still uploading. */
  get uploadsPending(): number {
    return this.data.uploads.length;
  }

  // ---- Groups (SPEC.md §5.6) ---------------------------------------------------------------

  /** Creates a group with this account as admin. Resolves to the new conversation id. */
  async createGroup(title: string, members: bigint[]): Promise<string> {
    const reply = this.expect(await this.request(FrameType.GROUP_CREATE, { title, memberAccountIds: members }), FrameType.CONVERSATION);
    const id = this.applyConversation(reply);
    await this.options.store.save(this.data);
    this.emit("conversation", id);
    return id;
  }

  /** One membership, role, or title change, or leaving. The SYSTEM notice that follows records it in the timeline. */
  async updateGroup(conversationId: string, change: PayloadInit<typeof FrameType.GROUP_UPDATE>["change"]): Promise<void> {
    const reply = this.expect(await this.request(FrameType.GROUP_UPDATE, { conversationId: fromHex(conversationId), change }), FrameType.CONVERSATION);
    this.applyConversation(reply);
    await this.options.store.save(this.data);
    this.emit("conversation", conversationId);
  }

  addMembers = (conversationId: string, accounts: bigint[]) => this.updateGroup(conversationId, { case: "addMembers", value: { accountIds: accounts } });
  removeMembers = (conversationId: string, accounts: bigint[]) => this.updateGroup(conversationId, { case: "removeMembers", value: { accountIds: accounts } });
  makeAdmins = (conversationId: string, accounts: bigint[]) => this.updateGroup(conversationId, { case: "makeAdmins", value: { accountIds: accounts } });
  renameGroup = (conversationId: string, title: string) => this.updateGroup(conversationId, { case: "setTitle", value: title });
  leaveGroup = (conversationId: string) => this.updateGroup(conversationId, { case: "leave", value: true });

  /** "Message info": who has, and who has read, one of this account's group messages. */
  async messageInfo(conversationId: string, msgId: string): Promise<{ recipients: number; members: { accountId: bigint; deliveredMs: number; readMs: number }[] }> {
    const reply = this.expect(await this.request(FrameType.RECEIPTS_GET, { conversationId: fromHex(conversationId), msgId: fromHex(msgId) }), FrameType.RECEIPTS);
    return {
      recipients: reply.recipients,
      members: reply.members.map((m) => ({ accountId: m.accountId, deliveredMs: Number(m.deliveredMs), readMs: Number(m.readMs) })),
    };
  }

  // ---- Reading, presence, typing, profiles --------------------------------------------------

  /** Marks every unread message in a conversation read, and tells their senders. */
  async markRead(conversationId: string): Promise<void> {
    const conversation = this.data.conversations[conversationId];
    if (!conversation) return;
    const unread = conversation.messages.filter((message) => message.direction === "in" && !message.read);
    if (!unread.length) return;
    for (const message of unread) message.read = true;
    this.queueReceipt(conversationId, "read", unread.map((message) => ({ senderAccount: message.senderAccount, msgId: message.msgId })));
    await this.options.store.save(this.data);
    for (const message of unread) this.emit("updated", message);
    void this.flushReceipts();
  }

  /** Follows these accounts' presence (replacing the previous set), also across reconnects. */
  async watchPresence(accounts: bigint[]): Promise<void> {
    this.presenceAccounts = [...accounts];
    if (this.state === "active") await this.subscribePresence();
  }

  private async subscribePresence(): Promise<void> {
    this.presenceConfirmed.clear();
    this.expect(await this.request(FrameType.PRESENCE_SUBSCRIBE, { accountIds: this.presenceAccounts }), FrameType.OK);
  }

  /**
   * The server leaves out accounts that share no conversation with us (SPEC.md
   * §6). Watching someone before the first message is exchanged therefore gets
   * no PRESENCE; once a message creates the conversation, subscribe again.
   */
  private refreshPresenceFor(peer: bigint): void {
    if (this.resubscribing || this.state !== "active" || !this.presenceAccounts.includes(peer) || this.presenceConfirmed.has(peer)) return;
    this.resubscribing = true;
    this.subscribePresence()
      .catch(() => {})
      .finally(() => (this.resubscribing = false));
  }

  /** Best effort: dropped if offline or too frequent. */
  setTyping(conversationId: string, active: boolean): void {
    if (this.state === "active") this.send(FrameType.TYPING, { conversationId: fromHex(conversationId), active });
  }

  /** Looks up accounts by username (case-insensitive), caching what it finds. */
  async lookup(usernames: string[]): Promise<Map<string, bigint>> {
    const reply = this.expect(await this.request(FrameType.PROFILES_GET, { usernames }), FrameType.PROFILES);
    for (const profile of reply.profiles) this.data.profiles[profile.accountId.toString()] = profile.username;
    this.emit("profiles");
    return new Map(reply.profiles.map((profile) => [profile.username.toLowerCase(), profile.accountId]));
  }

  private async fetchUnknownProfiles(): Promise<void> {
    if (this.state !== "active") return;
    const known = this.data.profiles;
    const unknown = new Set<string>();
    const consider = (id: string | undefined) => id && id !== "0" && !known[id] && unknown.add(id);
    for (const conversation of Object.values(this.data.conversations)) {
      consider(conversation.peerAccount);
      for (const member of conversation.members ?? []) consider(member.accountId);
      for (const message of conversation.messages.slice(-50)) {
        consider(message.senderAccount);
        for (const account of message.system?.accounts ?? []) consider(account);
      }
    }
    if (!unknown.size) return;
    try {
      const ids = [...unknown].map(BigInt);
      for (let i = 0; i < ids.length; i += 64) {
        const reply = this.expect(await this.request(FrameType.PROFILES_GET, { accountIds: ids.slice(i, i + 64) }), FrameType.PROFILES);
        for (const profile of reply.profiles) known[profile.accountId.toString()] = profile.username;
      }
      await this.options.store.save(this.data);
      this.emit("profiles");
    } catch {
      // Names are cosmetic; try again after the next delivery or reconnect.
    }
  }

  // ---- End-to-end encryption (SPEC.md §5.7, §5.8) -----------------------------------------

  /** The server reported a new key for an account: note it in the chat, and tell the UI. */
  private onKeyChanged(account: bigint): void {
    const conversationId = this.conversationId(account);
    const conversation = this.data.conversations[conversationId];
    if (conversation) {
      const entry: StoredMessage = {
        msgId: toHex(uuidv7()),
        conversationId,
        senderAccount: account.toString(),
        senderDevice: 0,
        text: "",
        direction: "system",
        time: Date.now(),
        afterSeq: lastSeq(conversation.messages),
        system: { event: "safety-number-changed", actor: account.toString(), accounts: [account.toString()] },
      };
      conversation.messages.push(entry);
      conversation.messages.sort(compareSeq);
      this.emit("message", entry);
    }
    this.emit("keyChange", account);
  }

  /** Devices left an account: every group it shares with this one gets a new sender key from here. */
  private onDevicesRemoved(account: bigint): void {
    for (const [id, conversation] of Object.entries(this.data.conversations)) {
      if (conversation.kind === "group" && conversation.members?.some((member) => member.accountId === account.toString())) this.e2ee.rotateSenderKey(id);
    }
  }

  /** The safety number with `peer`, after fetching their current key. Null if a key is unknown. */
  async safetyNumber(peer: bigint): Promise<string | null> {
    const number = await this.e2ee.safetyNumber(peer, this.state === "active");
    await this.options.store.save(this.data);
    return number;
  }

  /** True while a key change for `peer` waits to be accepted (sending to them is blocked). */
  keyChanged(peer: bigint): boolean {
    return this.e2ee.keyChanged(peer);
  }

  async acceptKeyChange(peer: bigint): Promise<void> {
    this.e2ee.acceptKeyChange(peer);
    await this.options.store.save(this.data);
    this.emit("conversation", this.conversationId(peer)); // sending is possible again
  }

  /** This account's devices as its signed list has them, plus any the server lists that aren't signed. */
  async ownDevices(): Promise<OwnDevice[]> {
    const devices = await this.e2ee.ownDevices();
    await this.options.store.save(this.data);
    return devices;
  }

  /** Primary device: a one-time code for linking a new device (SPEC.md §5.8). */
  createLinkCode(): Promise<{ code: string; expiresMs: number }> {
    return this.e2ee.createLinkCode();
  }

  linkRequests() {
    return this.e2ee.linkRequests();
  }

  /** Primary device: puts a linking device on the signed list. Compare fingerprints first. */
  async approveLink(requestId: string): Promise<void> {
    await this.e2ee.approveLink(requestId);
    await this.options.store.save(this.data);
  }

  /** Primary device: removes a device from the account. It's disconnected and gets nothing more. */
  async revokeDevice(deviceId: number): Promise<void> {
    await this.e2ee.revokeDevice(deviceId);
    await this.options.store.save(this.data);
  }

  // ---- The connection ---------------------------------------------------------------------

  /** Round-trip time to the relay in milliseconds: a PING the server answers with PONG (SPEC.md §7). */
  async ping(): Promise<number> {
    const started = performance.now();
    this.expect(await this.request(FrameType.PING, { nonce: crypto.getRandomValues(new Uint8Array(8)) }), FrameType.PONG);
    return performance.now() - started;
  }

  /** What this connection is and what the server's WELCOME said: for a status or network panel. */
  get connectionInfo(): {
    state: ConnectionState;
    transport: string | null;
    activeSince: number;
    serverId: string;
    heartbeatMs: number;
    deliveryWindow: number;
    maxFrameBytes: number;
  } {
    return {
      state: this.state,
      transport: this.connection?.description ?? null,
      activeSince: this.state === "active" ? this.activeSince : 0,
      serverId: this.welcome?.serverId ?? "",
      heartbeatMs: this.welcome?.heartbeatMs ?? 0,
      deliveryWindow: this.welcome?.deliveryWindow ?? 0,
      maxFrameBytes: this.welcome?.maxFrameBytes ?? 0,
    };
  }

  // ---- Reading local state ----------------------------------------------------------------

  conversationId(peer: bigint): string {
    return toHex(directConversationId(this.identity.accountId, peer));
  }

  messages(conversationId: string): StoredMessage[] {
    return this.data.conversations[conversationId]?.messages ?? [];
  }

  conversation(conversationId: string): ConversationState | undefined {
    return this.data.conversations[conversationId];
  }

  conversations(): {
    conversationId: string;
    kind: "direct" | "group";
    peerAccount: string;
    title: string;
    members: Member[];
    left: boolean;
    last: StoredMessage | undefined;
    unread: number;
  }[] {
    return Object.entries(this.data.conversations)
      .map(([conversationId, conversation]) => ({
        conversationId,
        kind: conversation.kind ?? "direct",
        peerAccount: conversation.peerAccount,
        title: conversation.title ?? "",
        members: conversation.members ?? [],
        left: conversation.left ?? false,
        last: conversation.messages.at(-1),
        unread: conversation.messages.filter((message) => message.direction === "in" && !message.read).length,
      }))
      .sort((a, b) => (b.last?.time ?? 0) - (a.last?.time ?? 0));
  }

  username(accountId: bigint | string): string | undefined {
    return this.data.profiles[accountId.toString()];
  }

  get outboxSize(): number {
    return this.data.outbox.length;
  }

  get highWaterSeq(): bigint {
    return BigInt(this.data.highWaterSeq);
  }
}

/** An Attachment from a decrypted message, or undefined if it's malformed. */
function attachmentInfo(value: Attachment): AttachmentInfo | undefined {
  if (value.mediaId.length !== 16 || value.key.length !== 32 || value.digest.length !== 32 || value.size > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  const size = Number(value.size);
  return {
    fileName: value.fileName || "file",
    contentType: value.contentType || "application/octet-stream",
    size,
    ciphertextSize: mediaLayout(size).ciphertextSize,
    key: toHex(value.key),
    digest: toHex(value.digest),
    mediaId: toHex(value.mediaId),
  };
}
