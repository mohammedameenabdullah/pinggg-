/**
 * A FrameChannel is one client connection seen as a sequence of NCP frames,
 * whatever carries them: a TLS stream (bytes, so frames are reassembled with
 * FrameDecoder) or a WebSocket (messages, each holding exactly one frame). The
 * server core only ever talks to FrameChannels, so it can't tell, and doesn't
 * care, which transport a device uses.
 */
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { FrameDecoder, FrameError, type Frame } from "@network-chat/protocol";
import { clientAddress } from "./proxyProtocol.js";
import { CloseCode, type WebSocketConnection } from "./websocket.js";

export interface FrameChannel {
  readonly transport: "tcp" | "websocket";
  readonly remoteAddress: string;
  /** Bytes queued in user space and not yet handed to the kernel. */
  readonly bufferedBytes: number;
  /** Queues one encoded frame. Returns false once the queue is above its high-water mark: "drain" follows when it's empty. */
  send(frame: Uint8Array): boolean;
  /** Flushes what's queued, then closes. */
  end(): void;
  /** Closes at once, dropping anything queued. */
  destroy(): void;
  on(event: "frame", listener: (frame: Frame) => void): this;
  /** A framing violation. The stream can't be trusted any more: answer with ERROR and end. */
  on(event: "frameError", listener: (error: FrameError) => void): this;
  /** After send() returned false: everything queued has gone to the kernel, so there's room for more. */
  on(event: "drain", listener: () => void): this;
  on(event: "close", listener: () => void): this;
}

/** NCP over a TCP (normally TLS) byte stream. */
export class TcpFrameChannel extends EventEmitter implements FrameChannel {
  readonly transport = "tcp";
  readonly remoteAddress: string;
  private readonly decoder: FrameDecoder;

  constructor(
    private readonly socket: Socket,
    maxFrameBytes: number,
    keepAliveMs = 30_000,
  ) {
    super();
    this.remoteAddress = clientAddress(socket);
    this.decoder = new FrameDecoder(maxFrameBytes);
    // Chat frames are small and latency-sensitive: don't let Nagle's algorithm
    // hold one back waiting for more data (and for delayed ACKs) to merge with.
    socket.setNoDelay(true);
    // A backstop for peers that vanish without a FIN or RST (SPEC.md §7);
    // NCP heartbeats normally notice first.
    socket.setKeepAlive(true, keepAliveMs);
    socket.on("data", (chunk: Buffer) => this.receive(chunk));
    socket.on("drain", () => this.emit("drain"));
    socket.on("error", () => {}); // "close" follows and reports it
    socket.once("close", () => this.emit("close"));
  }

  get bufferedBytes(): number {
    return this.socket.writableLength;
  }

  send(frame: Uint8Array): boolean {
    return !this.socket.destroyed && this.socket.write(frame);
  }

  end(): void {
    this.socket.end();
  }

  destroy(): void {
    this.socket.destroy();
  }

  private receive(chunk: Buffer): void {
    let frames: Frame[];
    try {
      frames = this.decoder.push(chunk);
    } catch (error) {
      if (!(error instanceof FrameError)) throw error;
      this.socket.pause(); // stop reading a stream that's lost its framing
      this.emit("frameError", error);
      return;
    }
    for (const frame of frames) this.emit("frame", frame);
  }
}

/** NCP over WebSocket: every binary message must hold exactly one complete frame (SPEC.md §2). */
export class WebSocketFrameChannel extends EventEmitter implements FrameChannel {
  readonly transport = "websocket";
  readonly remoteAddress: string;

  constructor(
    private readonly ws: WebSocketConnection,
    private readonly maxFrameBytes: number,
  ) {
    super();
    // Upgraded sockets are net.Sockets in practice; the type only promises a Duplex.
    this.remoteAddress = clientAddress(ws.socket as Socket);
    ws.on("message", (message: Buffer) => this.receive(message));
    ws.socket.on("drain", () => this.emit("drain"));
    ws.once("close", () => this.emit("close"));
  }

  get bufferedBytes(): number {
    return this.ws.bufferedAmount;
  }

  send(frame: Uint8Array): boolean {
    return this.ws.send(frame);
  }

  end(): void {
    this.ws.close(CloseCode.NORMAL);
  }

  destroy(): void {
    this.ws.socket.destroy();
  }

  private receive(message: Buffer): void {
    const decoder = new FrameDecoder(this.maxFrameBytes);
    try {
      const frames = decoder.push(message);
      if (frames.length !== 1 || decoder.buffered !== 0) {
        throw new FrameError("BAD_FRAME", "a WebSocket message must carry exactly one NCP frame");
      }
      this.emit("frame", frames[0]);
    } catch (error) {
      if (!(error instanceof FrameError)) throw error;
      this.emit("frameError", error);
    }
  }
}
