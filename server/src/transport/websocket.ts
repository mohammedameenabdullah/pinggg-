/**
 * A WebSocket server endpoint written from RFC 6455, so the handshake and the
 * framing are visible rather than hidden in a library. It carries NCP/2 frames
 * to browsers: every WebSocket binary message holds exactly one NCP frame
 * (protocol/SPEC.md §2). Production code would use the `ws` package.
 *
 * Covered: the HTTP/1.1 Upgrade handshake (§4.2), base framing (§5.2),
 * client-to-server masking (§5.3), fragmentation with control frames between
 * fragments (§5.4), ping/pong (§5.5.2-3), the closing handshake (§5.5.1, §7),
 * and status codes (§7.4). Not covered: extensions such as permessage-deflate
 * (none are negotiated, so RSV bits must be 0) and text messages (ncp.v2 is
 * binary-only, so a text message is refused with 1003).
 */
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const HANDSHAKE_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const CLOSE_TIMEOUT_MS = 5000;

export const Opcode = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
} as const;

export const CloseCode = {
  NORMAL: 1000,
  GOING_AWAY: 1001,
  PROTOCOL_ERROR: 1002,
  UNSUPPORTED_DATA: 1003,
  NO_STATUS: 1005, // never sent on the wire
  ABNORMAL: 1006, // never sent on the wire: the TCP connection ended without a close frame
  INVALID_PAYLOAD: 1007,
  POLICY_VIOLATION: 1008,
  MESSAGE_TOO_BIG: 1009,
  INTERNAL_ERROR: 1011,
} as const;

/** Sec-WebSocket-Accept: base64(SHA-1(key + GUID)). Proves the server read this handshake. */
export function acceptKey(secWebSocketKey: string): string {
  return createHash("sha1").update(secWebSocketKey + HANDSHAKE_GUID).digest("base64");
}

export type UpgradeCheck =
  | { ok: true; key: string; protocol: string }
  | { ok: false; status: number; reason: string; headers?: Record<string, string> };

function headerTokens(value: string | undefined): string[] {
  return (value ?? "").split(",").map((token) => token.trim().toLowerCase()).filter(Boolean);
}

/** Validates an Upgrade request (RFC 6455 §4.2.1) and picks the subprotocol. */
export function checkUpgrade(req: IncomingMessage, protocol: string): UpgradeCheck {
  if (req.method !== "GET") return { ok: false, status: 405, reason: "Method Not Allowed" };
  if (req.httpVersion !== "1.1") return { ok: false, status: 400, reason: "Bad Request" };
  if (!headerTokens(req.headers.upgrade).includes("websocket")) return { ok: false, status: 400, reason: "Bad Request" };
  if (!headerTokens(req.headers.connection).includes("upgrade")) return { ok: false, status: 400, reason: "Bad Request" };
  if (req.headers["sec-websocket-version"] !== "13") {
    return { ok: false, status: 426, reason: "Upgrade Required", headers: { "Sec-WebSocket-Version": "13" } };
  }
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || Buffer.from(key, "base64").length !== 16) return { ok: false, status: 400, reason: "Bad Request" };
  const offered = (req.headers["sec-websocket-protocol"] ?? "").split(",").map((token) => token.trim());
  if (!offered.includes(protocol)) return { ok: false, status: 400, reason: "Bad Request" };
  return { ok: true, key, protocol };
}

// ---- Framing -------------------------------------------------------------------

export interface WebSocketFrame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
}

/** A protocol violation. `closeCode` is what the endpoint sends before closing. */
export class WebSocketProtocolError extends Error {
  constructor(
    readonly closeCode: number,
    message: string,
  ) {
    super(message);
    this.name = "WebSocketProtocolError";
  }
}

/**
 * Encodes one frame. Servers send unmasked frames; clients must mask (§5.3),
 * which the tests use to play the client.
 */
export function encodeWebSocketFrame(opcode: number, payload: Uint8Array, options: { fin?: boolean; maskKey?: Uint8Array } = {}): Buffer {
  const { fin = true, maskKey } = options;
  const length = payload.length;
  const lengthBytes = length < 126 ? 0 : length < 65536 ? 2 : 8;
  const header = Buffer.alloc(2 + lengthBytes + (maskKey ? 4 : 0));
  header[0] = (fin ? 0x80 : 0) | opcode;
  header[1] = (maskKey ? 0x80 : 0) | (lengthBytes === 0 ? length : lengthBytes === 2 ? 126 : 127);
  if (lengthBytes === 2) header.writeUInt16BE(length, 2);
  if (lengthBytes === 8) header.writeBigUInt64BE(BigInt(length), 2);
  if (!maskKey) return Buffer.concat([header, payload]);
  header.set(maskKey, 2 + lengthBytes);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] ^= maskKey[i & 3];
  return Buffer.concat([header, masked]);
}

/**
 * Turns the bytes after the handshake into frames (§5.2). Like FrameDecoder it
 * keeps partial frames between reads, and it checks every length against the
 * limit before buffering the payload.
 */
export class WebSocketFrameParser {
  private pending: Buffer = Buffer.alloc(0);

  constructor(
    private readonly maxPayloadBytes: number,
    private readonly requireMask = true,
  ) {}

  push(chunk: Buffer): WebSocketFrame[] {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    const frames: WebSocketFrame[] = [];
    while (this.pending.length >= 2) {
      const b0 = this.pending[0];
      const b1 = this.pending[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      if (b0 & 0x70) throw new WebSocketProtocolError(CloseCode.PROTOCOL_ERROR, "RSV bits set but no extension was negotiated");
      if (![0x0, 0x1, 0x2, 0x8, 0x9, 0xa].includes(opcode)) throw new WebSocketProtocolError(CloseCode.PROTOCOL_ERROR, `reserved opcode 0x${opcode.toString(16)}`);
      const control = (opcode & 0x8) !== 0;
      if (control && !fin) throw new WebSocketProtocolError(CloseCode.PROTOCOL_ERROR, "control frames must not be fragmented");
      if (this.requireMask && !masked) throw new WebSocketProtocolError(CloseCode.PROTOCOL_ERROR, "client frames must be masked");

      let length = b1 & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.pending.length < 4) break;
        length = this.pending.readUInt16BE(2);
        if (length < 126) throw new WebSocketProtocolError(CloseCode.PROTOCOL_ERROR, "length not minimally encoded");
        offset = 4;
      } else if (length === 127) {
        if (this.pending.length < 10) break;
        const long = this.pending.readBigUInt64BE(2);
        if (long >> 63n) throw new WebSocketProtocolError(CloseCode.PROTOCOL_ERROR, "64-bit length has its top bit set");
        if (long < 65536n) throw new WebSocketProtocolError(CloseCode.PROTOCOL_ERROR, "length not minimally encoded");
        if (long > BigInt(this.maxPayloadBytes)) throw new WebSocketProtocolError(CloseCode.MESSAGE_TOO_BIG, `frame of ${long} bytes exceeds the limit`);
        length = Number(long);
        offset = 10;
      }
      if (control && length > 125) throw new WebSocketProtocolError(CloseCode.PROTOCOL_ERROR, "control frame payload over 125 bytes");
      if (length > this.maxPayloadBytes) throw new WebSocketProtocolError(CloseCode.MESSAGE_TOO_BIG, `frame of ${length} bytes exceeds the limit`);

      const maskOffset = offset;
      if (masked) offset += 4;
      if (this.pending.length < offset + length) break; // wait for the rest

      const payload = Buffer.from(this.pending.subarray(offset, offset + length));
      if (masked) {
        const mask = this.pending.subarray(maskOffset, maskOffset + 4);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      frames.push({ fin, opcode, payload });
      this.pending = this.pending.subarray(offset + length);
    }
    return frames;
  }
}

// ---- Connection ------------------------------------------------------------------

export interface WebSocketOptions {
  /** Subprotocol required from the client, e.g. "ncp.v2". */
  protocol: string;
  /** Largest message, after reassembling fragments. */
  maxMessageBytes: number;
}

type State = "open" | "closing" | "closed";

const VALID_CLOSE_CODES = new Set([1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014]);
const isValidCloseCode = (code: number) => VALID_CLOSE_CODES.has(code) || (code >= 3000 && code <= 4999);
const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * One server-side WebSocket. Events:
 *   "message" (data: Buffer)        a complete binary message
 *   "pong"    (payload: Buffer)
 *   "close"   (code: number, reason: string)   exactly once
 */
export class WebSocketConnection extends EventEmitter {
  private state: State = "open";
  private readonly parser: WebSocketFrameParser;
  private fragments: Buffer[] | null = null;
  private fragmentOpcode = 0;
  private fragmentBytes = 0;
  private closeTimer: NodeJS.Timeout | null = null;
  private closeEmitted = false;
  private receivedClose: { code: number; reason: string } | null = null;

  constructor(
    readonly socket: Duplex,
    readonly protocol: string,
    private readonly maxMessageBytes: number,
  ) {
    super();
    this.parser = new WebSocketFrameParser(maxMessageBytes);
    socket.on("data", (chunk: Buffer) => this.receive(chunk));
    socket.on("error", () => {}); // a reset socket also emits "close", handled below
    socket.on("close", () => this.finish(this.receivedClose?.code ?? CloseCode.ABNORMAL, this.receivedClose?.reason ?? ""));
  }

  /** Bytes queued in user space for this socket, for backpressure decisions. */
  get bufferedAmount(): number {
    return this.socket.writableLength;
  }

  get isOpen(): boolean {
    return this.state === "open";
  }

  private isClosed(): boolean {
    return this.state === "closed";
  }

  /** Sends one binary message. Returns false once the socket's buffer is above its high-water mark. */
  send(data: Uint8Array): boolean {
    if (this.state !== "open") return false;
    return this.socket.write(encodeWebSocketFrame(Opcode.BINARY, data));
  }

  ping(payload: Uint8Array = Buffer.alloc(0)): void {
    if (this.state === "open") this.socket.write(encodeWebSocketFrame(Opcode.PING, payload));
  }

  /** Starts the closing handshake (§7.1.2): send a close frame and wait for the peer's. */
  close(code: number = CloseCode.NORMAL, reason = ""): void {
    if (this.state !== "open") return;
    this.state = "closing";
    this.sendClose(code, reason);
    this.closeTimer = setTimeout(() => this.socket.destroy(), CLOSE_TIMEOUT_MS);
  }

  private receive(chunk: Buffer): void {
    if (this.state === "closed") return;
    let frames: WebSocketFrame[];
    try {
      frames = this.parser.push(chunk);
    } catch (error) {
      if (error instanceof WebSocketProtocolError) return this.fail(error.closeCode, error.message);
      throw error;
    }
    for (const frame of frames) {
      if (this.isClosed()) return; // a frame earlier in this read may have closed the connection
      this.handleFrame(frame);
    }
  }

  private handleFrame({ fin, opcode, payload }: WebSocketFrame): void {
    switch (opcode) {
      case Opcode.TEXT:
      case Opcode.BINARY:
        if (this.fragments) return this.fail(CloseCode.PROTOCOL_ERROR, "new message started before the previous one finished");
        if (fin) return this.deliver(opcode, payload);
        this.fragments = [payload];
        this.fragmentOpcode = opcode;
        this.fragmentBytes = payload.length;
        return;
      case Opcode.CONTINUATION:
        if (!this.fragments) return this.fail(CloseCode.PROTOCOL_ERROR, "continuation frame without a message to continue");
        this.fragmentBytes += payload.length;
        if (this.fragmentBytes > this.maxMessageBytes) return this.fail(CloseCode.MESSAGE_TOO_BIG, "message exceeds the limit");
        this.fragments.push(payload);
        if (fin) {
          const message = Buffer.concat(this.fragments);
          this.fragments = null;
          this.deliver(this.fragmentOpcode, message);
        }
        return;
      case Opcode.PING:
        if (this.state === "open") this.socket.write(encodeWebSocketFrame(Opcode.PONG, payload));
        return;
      case Opcode.PONG:
        this.emit("pong", payload);
        return;
      case Opcode.CLOSE:
        return this.handleClose(payload);
    }
  }

  private deliver(opcode: number, message: Buffer): void {
    if (opcode === Opcode.TEXT) return this.fail(CloseCode.UNSUPPORTED_DATA, "ncp.v2 carries binary messages only");
    if (this.state === "open") this.emit("message", message);
  }

  private handleClose(payload: Buffer): void {
    let code: number = CloseCode.NO_STATUS;
    let reason = "";
    if (payload.length === 1) return this.fail(CloseCode.PROTOCOL_ERROR, "close frame with a 1-byte payload");
    if (payload.length >= 2) {
      code = payload.readUInt16BE(0);
      if (!isValidCloseCode(code)) return this.fail(CloseCode.PROTOCOL_ERROR, `invalid close code ${code}`);
      try {
        reason = utf8.decode(payload.subarray(2));
      } catch {
        return this.fail(CloseCode.INVALID_PAYLOAD, "close reason is not valid UTF-8");
      }
    }
    this.receivedClose = { code, reason };
    if (this.state === "open") {
      // Peer started the handshake: echo its code, then the server closes TCP first (§7.1.1).
      this.state = "closing";
      this.sendClose(code === CloseCode.NO_STATUS ? CloseCode.NORMAL : code, "");
    }
    this.socket.end();
  }

  /** "Fail the WebSocket connection" (§7.1.7): send a close frame and drop the connection. */
  private fail(code: number, reason: string): void {
    if (this.state === "closed") return;
    if (this.state === "open") {
      this.state = "closing";
      this.sendClose(code, reason);
    }
    this.receivedClose ??= { code, reason };
    this.socket.end();
    this.closeTimer ??= setTimeout(() => this.socket.destroy(), CLOSE_TIMEOUT_MS);
  }

  private sendClose(code: number, reason: string): void {
    const reasonBytes = Buffer.from(reason, "utf8").subarray(0, 123); // control payloads are ≤ 125 bytes
    const payload = Buffer.alloc(2 + reasonBytes.length);
    payload.writeUInt16BE(code, 0);
    reasonBytes.copy(payload, 2);
    this.socket.write(encodeWebSocketFrame(Opcode.CLOSE, payload));
  }

  private finish(code: number, reason: string): void {
    this.state = "closed";
    if (this.closeTimer) clearTimeout(this.closeTimer);
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    this.emit("close", code, reason);
  }
}

/**
 * Completes an HTTP Upgrade on `socket` (from http.Server's "upgrade" event).
 * Returns the WebSocket, or null after answering with an HTTP error.
 *
 * No Origin check is needed for ncp.v2: the connection carries no ambient
 * credentials (no cookies), and a device must still sign the AUTH challenge,
 * so a cross-site page gains nothing by opening one.
 */
export function acceptWebSocket(req: IncomingMessage, socket: Duplex, head: Buffer, options: WebSocketOptions): WebSocketConnection | null {
  const check = checkUpgrade(req, options.protocol);
  if (!check.ok) {
    const extra = Object.entries(check.headers ?? {}).map(([name, value]) => `${name}: ${value}\r\n`).join("");
    socket.end(`HTTP/1.1 ${check.status} ${check.reason}\r\n${extra}Connection: close\r\nContent-Length: 0\r\n\r\n`);
    return null;
  }
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${acceptKey(check.key)}\r\n` +
      `Sec-WebSocket-Protocol: ${check.protocol}\r\n\r\n`,
  );
  // Bytes that arrived with the request (the client may send frames right
  // behind it) go back onto the socket, so they come out as its first "data"
  // event on a later tick, after the caller has attached its listeners.
  // Handling them right here would emit messages nobody is listening for yet.
  if (head.length) socket.unshift(head);
  return new WebSocketConnection(socket, check.protocol, options.maxMessageBytes);
}
