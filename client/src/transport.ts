/**
 * How the client reaches the server. A Transport opens one connection and
 * hands back complete NCP frames, whatever carries them: raw TLS in Node
 * (./node/tls.ts) or WebSocket here, which works in browsers and in Node 22+.
 */
import { FrameDecoder, FrameError, type Frame } from "@network-chat/protocol";

export interface TransportHandlers {
  onFrame(frame: Frame): void;
  /** Called exactly once, when the connection is gone for whatever reason. */
  onClose(reason: string): void;
}

export interface FrameConnection {
  readonly description: string;
  send(frame: Uint8Array): void;
  close(): void;
  /** Stop and restart reading from the network, where the transport can (TLS). Used by tests. */
  pause?(): void;
  resume?(): void;
}

export type Transport = (handlers: TransportHandlers) => Promise<FrameConnection>;

/** NCP over WebSocket (SPEC.md §1): subprotocol ncp.v2, one frame per binary message. */
export function webSocketTransport(url: string, connectTimeoutMs = 10_000): Transport {
  return (handlers) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(url, ["ncp.v2"]);
      ws.binaryType = "arraybuffer";
      let opened = false;
      let closed = false;
      const finish = (reason: string) => {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        if (!opened) reject(new Error(`WebSocket to ${url} failed: ${reason}`));
        handlers.onClose(reason);
      };
      // A server (or a proxy in front of it) can take the connection and never answer the upgrade.
      const timer = setTimeout(() => {
        finish("connect timeout");
        ws.close();
      }, connectTimeoutMs);
      ws.addEventListener("open", () => {
        if (closed) return ws.close();
        opened = true;
        clearTimeout(timer);
        resolve({
          description: `websocket ${url}`,
          send: (frame) => ws.readyState === WebSocket.OPEN && ws.send(frame),
          close: () => ws.close(1000),
        });
      });
      ws.addEventListener("message", (event) => {
        if (!(event.data instanceof ArrayBuffer)) return ws.close(1003);
        const decoder = new FrameDecoder();
        try {
          const frames = decoder.push(new Uint8Array(event.data));
          if (frames.length !== 1 || decoder.buffered !== 0) throw new FrameError("BAD_FRAME", "a WebSocket message must carry exactly one frame");
          handlers.onFrame(frames[0]);
        } catch {
          ws.close(1002);
        }
      });
      ws.addEventListener("close", (event) => finish(`websocket closed (${event.code})`));
      // Browsers follow a failed attempt's "error" with "close". Node 22 stops at "error", and waiting
      // for a "close" that never comes would leave the client offline for good.
      ws.addEventListener("error", () => !opened && finish("couldn't connect"));
    });
}
