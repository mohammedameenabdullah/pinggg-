/**
 * The two ways in (SPEC.md §1): raw TLS on its own port for native and CLI
 * clients, and a WebSocket upgrade on the HTTPS server for browsers. Both hand
 * the server core a FrameChannel.
 */
import type http from "node:http";
import type https from "node:https";
import tls from "node:tls";
import type { BlockList, Socket } from "node:net";
import { TcpFrameChannel, WebSocketFrameChannel, type FrameChannel } from "./channel.js";
import { acceptProxyProtocol, clientAddress, setClientAddress, type ProxyStats } from "./proxyProtocol.js";
import { acceptWebSocket } from "./websocket.js";

/** ALPN protocol id (RFC 7301) that NCP clients offer during the TLS handshake. */
export const NCP_ALPN = "ncp/2";
/** WebSocket subprotocol (Sec-WebSocket-Protocol) for NCP. */
export const NCP_WEBSOCKET_PROTOCOL = "ncp.v2";
export const NCP_WEBSOCKET_PATH = "/v2/ws";

export interface TcpListenerOptions {
  host: string;
  port: number;
  cert: string | Buffer;
  key: string | Buffer;
  maxFrameBytes: number;
  onChannel: (channel: FrameChannel) => void;
  onTlsError?: (error: Error, remoteAddress: string | undefined) => void;
  /** Read PROXY protocol headers from these peers (an L4 load balancer). */
  proxy?: { trusted: BlockList; stats: ProxyStats; log: (message: string) => void };
}

/**
 * TLS 1.3 only (both ends are ours, so there's no legacy client to support),
 * and the client must negotiate ALPN "ncp/2". A client speaking anything else
 * fails during the handshake, before it reaches any application code.
 */
export async function listenTcp(options: TcpListenerOptions): Promise<tls.Server> {
  const server = tls.createServer({
    cert: options.cert,
    key: options.key,
    minVersion: "TLSv1.3",
    ALPNProtocols: [NCP_ALPN],
  });
  server.on("secureConnection", (socket) => {
    if (socket.alpnProtocol !== NCP_ALPN) {
      socket.destroy(); // client offered no ALPN, so the handshake couldn't reject it
      return;
    }
    options.onChannel(new TcpFrameChannel(socket, options.maxFrameBytes));
  });
  server.on("tlsClientError", (error, socket) => options.onTlsError?.(error, clientAddress(socket)));
  if (options.proxy) acceptProxyProtocol(server, options.proxy.trusted, options.proxy.log, options.proxy.stats);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server;
}

export interface WebSocketListenerOptions {
  maxFrameBytes: number;
  onChannel: (channel: FrameChannel) => void;
  /** Who sent an upgrade request, when that's not simply the socket's peer (requestAddress). */
  addressOf?: (req: http.IncomingMessage) => string;
}

/** Accepts NCP WebSocket upgrades at /v2/ws on an existing HTTP(S) server. */
export function attachWebSocket(server: http.Server | https.Server, options: WebSocketListenerOptions): void {
  server.on("upgrade", (req, socket, head: Buffer) => {
    const path = new URL(req.url ?? "/", "http://placeholder").pathname;
    if (path !== NCP_WEBSOCKET_PATH) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const ws = acceptWebSocket(req, socket, head, { protocol: NCP_WEBSOCKET_PROTOCOL, maxMessageBytes: options.maxFrameBytes });
    if (!ws) return;
    // From here on the connection is this one client's, so the address can stay with the socket.
    if (options.addressOf) setClientAddress(socket as Socket, options.addressOf(req));
    options.onChannel(new WebSocketFrameChannel(ws, options.maxFrameBytes));
  });
}
