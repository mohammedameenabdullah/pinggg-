/**
 * The internal link between gateways and routers (protocol/SPEC.md §14.4): a
 * long-lived TCP connection from each gateway to each router, carrying many
 * requests at once. Every call has an id, and answers come back as they're
 * ready, in any order: request multiplexing, so a slow request doesn't hold up
 * the ones behind it (no head-of-line blocking at this layer) and there's no
 * connection setup per request.
 *
 * It reuses NCP/2's framing (protocol/src/frame.ts) with its own frame types:
 *
 *   [length u32][type u8][flags u8 = 0][id u32][payload]
 *
 *   HELLO    0x01  gateway → router   {"node": instance id, "v": 1} as UTF-8 JSON
 *   WELCOME  0x02  router → gateway   {"node": instance id}
 *   CALL     0x03  gateway → router   id = call id; [account u64][device u32][type u8][frame id u32][client payload]
 *   RESULT   0x04  router → gateway   id = call id; zero or more complete client frames, written to the client as is
 *   GOAWAY   0x05  router → gateway   no new calls on this link; calls already sent are still answered
 *
 * GOAWAY is HTTP/2's idea: a router being deployed tells its gateways to send
 * new work elsewhere, finishes what it has, and only then disconnects, so a
 * deploy costs clients nothing.
 *
 * The link is plain TCP on a private network; between machines it would be
 * mutual TLS.
 */
import { EventEmitter } from "node:events";
import net from "node:net";
import { encodeFrame, FrameDecoder, type Frame } from "@network-chat/protocol";
import type { RouterService } from "../core/routerService.js";
import type { DeviceAddress } from "../store.js";

export const LinkFrame = { HELLO: 0x01, WELCOME: 0x02, CALL: 0x03, RESULT: 0x04, GOAWAY: 0x05 } as const;

const MAX_LINK_FRAME = 16 * 1024 * 1024;
const CALL_HEADER = 8 + 4 + 1 + 4;

const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const parseJson = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;

export function encodeCall(id: number, sender: DeviceAddress, frame: Frame): Uint8Array {
  const payload = new Uint8Array(CALL_HEADER + frame.payload.length);
  const view = new DataView(payload.buffer);
  view.setBigUint64(0, sender.accountId);
  view.setUint32(8, sender.deviceId);
  view.setUint8(12, frame.type);
  view.setUint32(13, frame.id);
  payload.set(frame.payload, CALL_HEADER);
  return encodeFrame(LinkFrame.CALL, id, payload);
}

export function decodeCall(payload: Uint8Array): { sender: DeviceAddress; frame: Frame } {
  if (payload.length < CALL_HEADER) throw new Error("CALL shorter than its header");
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    sender: { accountId: view.getBigUint64(0), deviceId: view.getUint32(8) },
    frame: { type: view.getUint8(12), flags: 0, id: view.getUint32(13), payload: payload.subarray(CALL_HEADER) },
  };
}

// ---- Router side ------------------------------------------------------------------------------

export class LinkServer {
  private readonly server: net.Server;
  private readonly sockets = new Set<net.Socket>();
  private draining = false;
  readonly stats = { links: 0, calls: 0 };

  constructor(
    private readonly service: RouterService,
    private readonly instance: string,
    private readonly log: (message: string) => void,
  ) {
    this.server = net.createServer((socket) => this.accept(socket));
  }

  get port(): number {
    return (this.server.address() as net.AddressInfo | null)?.port ?? 0;
  }

  get linkCount(): number {
    return this.sockets.size;
  }

  async listen(host: string, port: number): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    return this.port;
  }

  /** GOAWAY to every gateway, then wait (up to `timeoutMs`) for the calls already sent. */
  async drain(timeoutMs: number): Promise<void> {
    this.draining = true;
    for (const socket of this.sockets) socket.write(encodeFrame(LinkFrame.GOAWAY, 0, json({ reason: "draining" })));
    const deadline = Date.now() + timeoutMs;
    // A gateway may have sent calls just before it read GOAWAY: give them a moment to arrive.
    await new Promise((resolve) => setTimeout(resolve, 100));
    while (this.service.inFlight > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  }

  async close(): Promise<void> {
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    for (const socket of this.sockets) socket.end();
    setTimeout(() => {
      for (const socket of this.sockets) socket.destroy();
    }, 500).unref();
    await closed;
  }

  /** Drops every link at once without GOAWAY, as a crash would (tests simulate crashed routers with it). */
  abort(): void {
    this.server.close();
    for (const socket of this.sockets) socket.destroy();
  }

  private accept(socket: net.Socket): void {
    this.sockets.add(socket);
    this.stats.links++;
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 5_000);
    const decoder = new FrameDecoder(MAX_LINK_FRAME);
    let peer = socket.remoteAddress ?? "?";
    socket.on("data", (chunk: Buffer) => {
      let frames: Frame[];
      try {
        frames = decoder.push(chunk);
      } catch (error) {
        this.log(`[link] bad frame from ${peer}: ${(error as Error).message}`);
        socket.destroy();
        return;
      }
      for (const frame of frames) {
        if (frame.type === LinkFrame.HELLO) {
          peer = String(parseJson(frame.payload).node ?? peer);
          socket.write(encodeFrame(LinkFrame.WELCOME, frame.id, json({ node: this.instance })));
          if (this.draining) socket.write(encodeFrame(LinkFrame.GOAWAY, 0, json({ reason: "draining" })));
        } else if (frame.type === LinkFrame.CALL) {
          this.call(socket, frame);
        }
      }
    });
    socket.on("error", () => {});
    socket.once("close", () => this.sockets.delete(socket));
  }

  private call(socket: net.Socket, frame: Frame): void {
    this.stats.calls++;
    let request;
    try {
      request = decodeCall(frame.payload);
    } catch {
      socket.destroy();
      return;
    }
    void this.service.handle(request.sender, request.frame).then((reply) => {
      if (!socket.destroyed) socket.write(encodeFrame(LinkFrame.RESULT, frame.id, reply));
    });
  }
}

// ---- Gateway side -----------------------------------------------------------------------------

/** A call failed at the link. `sent`: the router may have received (and acted on) it. */
export class LinkError extends Error {
  constructor(
    message: string,
    readonly sent: boolean,
    /** The router never answered (it may be hung, not gone): retrying elsewhere could apply the request twice. */
    readonly timedOut = false,
  ) {
    super(message);
    this.name = "LinkError";
  }
}

interface Call {
  resolve: (frames: Uint8Array) => void;
  reject: (error: LinkError) => void;
  timer: NodeJS.Timeout;
}

export type LinkState = "connecting" | "up" | "draining" | "closed";

export class RouterLink extends EventEmitter {
  state: LinkState = "connecting";
  private socket: net.Socket | null = null;
  private readonly calls = new Map<number, Call>();
  private nextId = 1;

  constructor(
    /** The router's instance id and link address. */
    readonly router: string,
    private readonly address: string,
    private readonly instance: string,
    private readonly callTimeoutMs: number,
  ) {
    super();
  }

  get pending(): number {
    return this.calls.size;
  }

  /** Connects and does HELLO/WELCOME; rejects if that doesn't finish within `timeoutMs`. */
  connect(timeoutMs = 2_000): Promise<void> {
    const separator = this.address.lastIndexOf(":");
    const host = this.address.slice(0, separator).replace(/^\[|\]$/g, "");
    const port = Number(this.address.slice(separator + 1));
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port });
      this.socket = socket;
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 5_000);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new LinkError(`no answer from router ${this.router} at ${this.address}`, false));
      }, timeoutMs);
      const decoder = new FrameDecoder(MAX_LINK_FRAME);
      socket.on("connect", () => socket.write(encodeFrame(LinkFrame.HELLO, 0, json({ node: this.instance, v: 1 }))));
      socket.on("data", (chunk: Buffer) => {
        let frames: Frame[];
        try {
          frames = decoder.push(chunk);
        } catch {
          socket.destroy();
          return;
        }
        for (const frame of frames) {
          if (frame.type === LinkFrame.WELCOME && this.state === "connecting") {
            clearTimeout(timer);
            this.state = "up";
            resolve();
            this.emit("state");
          } else if (frame.type === LinkFrame.RESULT) {
            const call = this.calls.get(frame.id);
            if (!call) continue; // timed out already
            this.calls.delete(frame.id);
            clearTimeout(call.timer);
            call.resolve(frame.payload);
          } else if (frame.type === LinkFrame.GOAWAY && this.state === "up") {
            this.state = "draining";
            this.emit("state");
            this.closeWhenIdle();
          }
        }
      });
      socket.on("error", () => {});
      socket.once("close", () => {
        clearTimeout(timer);
        const wasConnecting = this.state === "connecting";
        this.state = "closed";
        this.socket = null;
        // The pool rebuilds its ring on this event, before the failed calls below are retried.
        this.emit("state");
        for (const call of this.calls.values()) {
          clearTimeout(call.timer);
          call.reject(new LinkError(`the link to router ${this.router} closed`, true));
        }
        this.calls.clear();
        if (wasConnecting) reject(new LinkError(`couldn't connect to router ${this.router} at ${this.address}`, false));
      });
    });
  }

  call(sender: DeviceAddress, frame: Frame): Promise<Uint8Array> {
    if (this.state !== "up" || !this.socket) return Promise.reject(new LinkError(`router ${this.router} isn't taking calls`, false));
    const id = this.nextId;
    this.nextId = this.nextId >= 0xffffffff ? 1 : this.nextId + 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.calls.delete(id);
        reject(new LinkError(`router ${this.router} didn't answer within ${this.callTimeoutMs} ms`, true, true));
      }, this.callTimeoutMs);
      this.calls.set(id, { resolve, reject, timer });
      this.socket!.write(encodeCall(id, sender, frame));
    });
  }

  /** Disconnects once every call sent has been answered. */
  closeWhenIdle(): void {
    const check = () => {
      if (this.calls.size === 0 || !this.socket) {
        this.socket?.end();
        return;
      }
      setTimeout(check, 20).unref();
    };
    check();
  }

  destroy(): void {
    this.socket?.destroy();
  }
}
