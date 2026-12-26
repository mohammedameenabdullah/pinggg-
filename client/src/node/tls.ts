/**
 * NCP over raw TLS 1.3 (SPEC.md §1): the lower-layer path that browsers can't
 * take. The client offers ALPN "ncp/2", turns Nagle off (small frames, latency
 * matters), and enables TCP keepalive as a backstop for NCP's own heartbeats.
 */
import tls from "node:tls";
import { FrameDecoder, FrameError } from "@network-chat/protocol";
import type { Transport } from "../transport.js";
import type { Certificates } from "./http.js";

export interface TlsTransportOptions {
  host: string;
  port: number;
  /** PEM certificate(s) to trust, for a development server's self-signed certificate. */
  ca?: Certificates;
  /** Name to verify the certificate against (defaults to host). */
  servername?: string;
  connectTimeoutMs?: number;
}

export function tlsTransport(options: TlsTransportOptions): Transport {
  return (handlers) =>
    new Promise((resolve, reject) => {
      const socket = tls.connect({
        host: options.host,
        port: options.port,
        ca: options.ca,
        servername: options.servername ?? options.host,
        ALPNProtocols: ["ncp/2"],
        minVersion: "TLSv1.3",
      });
      const decoder = new FrameDecoder();
      let connected = false;
      let closed = false;
      const timer = setTimeout(() => socket.destroy(new Error("connect timeout")), options.connectTimeoutMs ?? 10_000);

      socket.once("secureConnect", () => {
        clearTimeout(timer);
        if (socket.alpnProtocol !== "ncp/2") {
          socket.destroy();
          return reject(new Error("server didn't agree to ALPN ncp/2"));
        }
        connected = true;
        socket.setNoDelay(true);
        socket.setKeepAlive(true, 30_000);
        resolve({
          description: `tls ${options.host}:${options.port}`,
          send: (frame) => {
            if (!socket.destroyed) socket.write(frame);
          },
          close: () => socket.end(),
          pause: () => socket.pause(),
          resume: () => socket.resume(),
        });
      });
      socket.on("data", (chunk: Buffer) => {
        try {
          for (const frame of decoder.push(chunk)) handlers.onFrame(frame);
        } catch (error) {
          if (error instanceof FrameError) socket.destroy();
          else throw error;
        }
      });
      socket.on("error", (error) => {
        clearTimeout(timer);
        if (!connected) reject(error);
      });
      socket.on("close", () => {
        clearTimeout(timer);
        if (connected && !closed) {
          closed = true;
          handlers.onClose("tls connection closed");
        }
      });
    });
}
