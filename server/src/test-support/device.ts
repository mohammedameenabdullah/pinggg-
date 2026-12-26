/**
 * A scriptable NCP client for integration tests: it registers over the HTTP
 * API, connects over raw TLS or WebSocket, signs AUTH with its own Ed25519 key,
 * and lets a test send any frame and wait for specific ones. Unlike the real
 * client, it never acts on its own: no automatic acks, pongs, or reconnects,
 * so tests control exactly what the server sees.
 */
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import tls from "node:tls";
import {
  authTranscript,
  decodeFrame,
  directConversationId,
  encodeMessage,
  FrameDecoder,
  FrameType,
  Kind,
  signedPrekeyTranscript,
  uuidv7,
  type DecodedFrame,
  type PayloadInit,
} from "@network-chat/protocol";
import type { DeviceAddress } from "../store.js";
import type { Harness } from "./harness.js";

type Waiter = { match: (frame: DecodedFrame) => boolean; resolve: (frame: DecodedFrame) => void };
type OfType<T extends FrameType> = Extract<DecodedFrame, { type: T }>;

export class TestConnection {
  private readonly buffered: DecodedFrame[] = [];
  private readonly waiters: Waiter[] = [];
  private nextId = 1;
  /** The device this connection belongs to, once TestDevice.connect() has opened it. */
  owner: DeviceAddress | null = null;
  readonly closed: Promise<void>;
  private markClosed!: () => void;
  isClosed = false;

  constructor(
    private readonly write: (bytes: Uint8Array) => void,
    private readonly end: () => void,
    readonly destroy: () => void,
    /** Stop / restart reading the socket (TLS only): lets a test play a client that has stalled. */
    readonly pause: () => void = () => {},
    readonly resume: () => void = () => {},
  ) {
    this.closed = new Promise((resolve) => (this.markClosed = resolve));
  }

  /** Called by the transport for every decoded frame and on close. */
  receive(frame: DecodedFrame): void {
    const index = this.waiters.findIndex((waiter) => waiter.match(frame));
    if (index >= 0) this.waiters.splice(index, 1)[0].resolve(frame);
    else this.buffered.push(frame);
  }

  onClose(): void {
    this.isClosed = true;
    this.markClosed();
  }

  raw(bytes: Uint8Array): void {
    this.write(bytes);
  }

  /** Sends a frame. Returns the id used, so a test can match the response. */
  send<T extends FrameType>(type: T, message: PayloadInit<T>, id?: number): number {
    const frameId = id ?? this.nextId++;
    this.write(encodeMessage(type, message, frameId));
    return frameId;
  }

  /** Sends a request and resolves with whatever frame answers it (by id). */
  request<T extends FrameType>(type: T, message: PayloadInit<T>): Promise<DecodedFrame> {
    const id = this.send(type, message);
    return this.waitFor((frame) => frame.id === id, `response to ${id}`);
  }

  /** The next frame of `type`, buffered or yet to come. */
  next<T extends FrameType>(type: T, timeoutMs = 3_000): Promise<OfType<T>> {
    return this.waitFor((frame) => frame.type === type, `frame type ${type}`, timeoutMs) as Promise<OfType<T>>;
  }

  waitFor(match: (frame: DecodedFrame) => boolean, what: string, timeoutMs = 3_000): Promise<DecodedFrame> {
    const index = this.buffered.findIndex(match);
    if (index >= 0) return Promise.resolve(this.buffered.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error(`timed out after ${timeoutMs} ms waiting for ${what}`));
      }, timeoutMs);
      const waiter: Waiter = {
        match,
        resolve: (frame) => {
          clearTimeout(timer);
          resolve(frame);
        },
      };
      this.waiters.push(waiter);
    });
  }

  /** Asserts no frame of `type` arrives within `ms`. */
  async expectNone(type: FrameType, ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
    const found = this.buffered.find((frame) => frame.type === type);
    if (found) throw new Error(`unexpected frame type ${type}`);
  }

  /** Frames received but not yet consumed by next() / waitFor(). */
  pending(type?: FrameType): DecodedFrame[] {
    return this.buffered.filter((frame) => type === undefined || frame.type === type);
  }

  close(): void {
    this.end();
  }
}

export class TestDevice implements DeviceAddress {
  connection: TestConnection | null = null;
  /** The AUTH_OK from the last connect(), e.g. for its inbox_backlog. */
  authOk: OfType<typeof FrameType.AUTH_OK> | null = null;

  private constructor(
    readonly harness: Harness,
    readonly username: string,
    readonly accountId: bigint,
    readonly deviceId: number,
    private readonly privateKey: KeyObject,
  ) {}

  static keyPair(): { publicKey: Uint8Array; privateKey: KeyObject } {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    return { publicKey: Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url"), privateKey };
  }

  /**
   * Registers a new account through the HTTP API, reading the code from the
   * harness's mailbox. With `oneTimePrekeys`, uploads a signed prekey (id 1) and
   * that many one-time prekeys (ids 1..n) at verification, as real clients do.
   */
  static async register(harness: Harness, username: string, oneTimePrekeys = 0): Promise<TestDevice> {
    const { publicKey, privateKey } = TestDevice.keyPair();
    const email = `${username.toLowerCase()}@example.test`;
    const started = await fetch(`${harness.baseUrl}/v2/accounts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, email, device: { signing_key: Buffer.from(publicKey).toString("base64url"), name: `${username}'s laptop` } }),
    });
    if (started.status !== 202) throw new Error(`register ${username}: ${started.status} ${await started.text()}`);
    const { pending_id } = (await started.json()) as { pending_id: string };
    const verified = await fetch(`${harness.baseUrl}/v2/accounts/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pending_id,
        code: harness.mailbox.codes.get(email),
        prekeys: oneTimePrekeys ? TestDevice.prekeysJson((data) => sign(null, data, privateKey), oneTimePrekeys) : undefined,
      }),
    });
    if (verified.status !== 201) throw new Error(`verify ${username}: ${verified.status} ${await verified.text()}`);
    const { account_id, device_id } = (await verified.json()) as { account_id: string; device_id: number };
    return new TestDevice(harness, username, BigInt(account_id), device_id, privateKey);
  }

  /** Another device on the same account (inserted directly; see Harness.addDevice). */
  async addDevice(): Promise<TestDevice> {
    const { publicKey, privateKey } = TestDevice.keyPair();
    const deviceId = await this.harness.addDevice(this.accountId, publicKey);
    return new TestDevice(this.harness, this.username, this.accountId, deviceId, privateKey);
  }

  /** Prekeys as the HTTP API takes them. The X25519 keys are random bytes: the server never uses them, only stores them. */
  static prekeysJson(signBytes: (data: Uint8Array) => Uint8Array, oneTime: number, firstId = 1) {
    const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
    const publicKey = randomBytes(32);
    return {
      signed_prekey: { key_id: 1, public_key: b64(publicKey), signature: b64(signBytes(signedPrekeyTranscript(1, publicKey))) },
      one_time_prekeys: Array.from({ length: oneTime }, (_, i) => ({ key_id: firstId + i, public_key: b64(randomBytes(32)) })),
    };
  }

  /** A device with a key pair but no account yet: a device about to be linked (SPEC.md §5.8). */
  static unlinked(harness: Harness): { publicKey: Uint8Array; sign: (data: Uint8Array) => Uint8Array; become: (accountId: bigint, deviceId: number, username: string) => TestDevice } {
    const { publicKey, privateKey } = TestDevice.keyPair();
    return {
      publicKey,
      sign: (data) => sign(null, data, privateKey),
      become: (accountId, deviceId, username) => new TestDevice(harness, username, accountId, deviceId, privateKey),
    };
  }

  /** Signs arbitrary bytes with this device's Ed25519 key (device lists, signed prekeys). */
  signBytes(data: Uint8Array): Uint8Array {
    return sign(null, data, this.privateKey);
  }

  /** Opens a connection; with `authenticate` (the default) also completes HELLO/AUTH. */
  async connect(options: { transport?: "tcp" | "websocket"; authenticate?: boolean; keepaliveHintMs?: number; via?: Harness } = {}): Promise<TestConnection> {
    // via: which gateway to connect to, in a cluster test (default: the harness the device was made with).
    const node = options.via ?? this.harness;
    const connection = options.transport === "websocket" ? await this.openWebSocket(node) : await this.openTls(node);
    connection.owner = { accountId: this.accountId, deviceId: this.deviceId };
    this.connection = connection;
    if (options.authenticate ?? true) this.authOk = await this.authenticate(connection, options.keepaliveHintMs);
    return connection;
  }

  async authenticate(connection: TestConnection, keepaliveHintMs = 0): Promise<OfType<typeof FrameType.AUTH_OK>> {
    const welcome = await connection.request(FrameType.HELLO, { versions: [2], clientName: "ncp-test", keepaliveHintMs });
    if (welcome.type !== FrameType.WELCOME) throw new Error(`expected WELCOME, got ${welcome.type}`);
    const signature = sign(null, authTranscript(welcome.message.serverNonce, this.accountId, this.deviceId), this.privateKey);
    const ok = await connection.request(FrameType.AUTH, { accountId: this.accountId, deviceId: this.deviceId, signature });
    if (ok.type !== FrameType.AUTH_OK) throw new Error(`expected AUTH_OK, got frame type ${ok.type}`);
    return ok;
  }

  signChallenge(nonce: Uint8Array, accountId = this.accountId, deviceId = this.deviceId): Uint8Array {
    return sign(null, authTranscript(nonce, accountId, deviceId), this.privateKey);
  }

  conversationWith(other: DeviceAddress): Uint8Array {
    return directConversationId(this.accountId, other.accountId);
  }

  /**
   * SENDs `text` (as stand-in ciphertext; the server never looks inside) to
   * every device in `targets`. Resolves with the response frame.
   */
  sendText(conversationId: Uint8Array, targets: DeviceAddress[], text: string, msgId: Uint8Array = uuidv7()): Promise<DecodedFrame> {
    return this.connection!.request(FrameType.SEND, {
      msgId,
      conversationId,
      kind: Kind.MESSAGE,
      body: {
        case: "perDevice",
        value: { entries: targets.map((target) => ({ accountId: target.accountId, deviceId: target.deviceId, ciphertext: new TextEncoder().encode(text) })) },
      },
    });
  }

  private openTls(node: Harness): Promise<TestConnection> {
    return new Promise((resolve, reject) => {
      const socket = tls.connect({ host: "127.0.0.1", port: node.tcpPort, ca: node.cert, servername: "localhost", ALPNProtocols: ["ncp/2"] });
      const decoder = new FrameDecoder();
      const connection = new TestConnection(
        (bytes) => socket.write(bytes),
        () => socket.end(),
        () => socket.destroy(),
        () => socket.pause(),
        () => socket.resume(),
      );
      socket.on("data", (chunk: Buffer) => {
        for (const frame of decoder.push(chunk)) connection.receive(decodeFrame(frame)!);
      });
      socket.on("error", () => {});
      socket.on("close", () => connection.onClose());
      socket.once("secureConnect", () => resolve(connection));
      socket.once("error", reject);
    });
  }

  private openWebSocket(node: Harness): Promise<TestConnection> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${node.httpPort}/v2/ws`, ["ncp.v2"]);
      ws.binaryType = "arraybuffer";
      const connection = new TestConnection(
        (bytes) => ws.send(bytes),
        () => ws.close(),
        () => ws.close(),
      );
      ws.addEventListener("message", (event) => {
        const [frame] = new FrameDecoder().push(new Uint8Array(event.data as ArrayBuffer));
        connection.receive(decodeFrame(frame)!);
      });
      ws.addEventListener("close", () => connection.onClose());
      ws.addEventListener("open", () => resolve(connection), { once: true });
      ws.addEventListener("error", () => reject(new Error("WebSocket failed to open")), { once: true });
    });
  }
}
