/**
 * The PROXY protocol (HAProxy's spec, versions 1 and 2): how an L4 load
 * balancer tells the server who the client really is. A TCP proxy opens its
 * own connection to the server, so the server sees the proxy's address, and
 * per-address limits (sign-in attempts, registrations, media) would lump every
 * client together. The proxy therefore starts the connection with a short
 * header carrying the original addresses, then relays the client's bytes
 * (TLS, HTTP, or WebSocket) untouched.
 *
 *   v2 (binary):  \r\n\r\n\0\r\nQUIT\n   12-byte signature
 *                 0x2C                    version 2, command (0 LOCAL, 1 PROXY)
 *                 0xAF                    family (1 IPv4, 2 IPv6) and transport (1 stream)
 *                 len u16                 bytes that follow
 *                 src addr, dst addr, src port, dst port, then optional TLVs
 *   v1 (text):    PROXY TCP4 203.0.113.7 10.0.0.2 51234 443\r\n
 *
 * LOCAL means the proxy itself is talking (a health check): keep the socket's
 * own address.
 *
 * A header is only believed from the configured proxies: anyone else could
 * claim any address. From them a header is optional, since its first bytes
 * can't be mistaken for TLS (0x16) or HTTP. From anyone else it isn't parsed
 * at all, so it simply fails the TLS or HTTP handshake.
 */
import type { IncomingMessage } from "node:http";
import net from "node:net";

export const PROXY_V2_SIGNATURE = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a]);
const V1_PREFIX = Buffer.from("PROXY ", "latin1");
const V1_MAX = 107; // the longest v1 line the spec allows, CRLF included
const V2_MAX = 16 + 1024; // fixed part plus addresses and a reasonable amount of TLVs
const HEADER_TIMEOUT_MS = 3_000;

export interface ProxyHeader {
  /** Bytes the header took. */
  length: number;
  /** "PROXY": relayed for a client. "LOCAL": the proxy's own connection, e.g. a health check. */
  command: "PROXY" | "LOCAL";
  source?: { address: string; port: number };
  destination?: { address: string; port: number };
}

export class ProxyHeaderError extends Error {
  override name = "ProxyHeaderError";
}

/**
 * Parses a PROXY header at the start of `data`. Returns "more" if `data` could
 * be the start of one but is incomplete, null if it can't be a header at all.
 */
export function parseProxyHeader(data: Buffer): ProxyHeader | "more" | null {
  if (couldBe(data, PROXY_V2_SIGNATURE)) return data.length < 16 ? "more" : parseV2(data);
  if (couldBe(data, V1_PREFIX)) return data.length < V1_PREFIX.length ? "more" : parseV1(data);
  return null;
}

/** True if `data` and `prefix` agree on their common length. */
function couldBe(data: Buffer, prefix: Buffer): boolean {
  const n = Math.min(data.length, prefix.length);
  return data.subarray(0, n).equals(prefix.subarray(0, n));
}

function parseV2(data: Buffer): ProxyHeader | "more" {
  const versionCommand = data[12];
  if (versionCommand >> 4 !== 2) throw new ProxyHeaderError(`unsupported PROXY protocol version ${versionCommand >> 4}`);
  const command = versionCommand & 0x0f;
  if (command > 1) throw new ProxyHeaderError(`unknown PROXY command ${command}`);
  const family = data[13] >> 4;
  const length = 16 + data.readUInt16BE(14);
  if (length > V2_MAX) throw new ProxyHeaderError(`PROXY header of ${length} bytes is too long`);
  if (data.length < length) return "more";
  if (command === 0) return { length, command: "LOCAL" };
  const body = data.subarray(16, length);
  if (family === 1 && body.length >= 12) {
    const ip = (offset: number) => [...body.subarray(offset, offset + 4)].join(".");
    return { length, command: "PROXY", source: { address: ip(0), port: body.readUInt16BE(8) }, destination: { address: ip(4), port: body.readUInt16BE(10) } };
  }
  if (family === 2 && body.length >= 36) {
    const ip = (offset: number) => ipv6(body.subarray(offset, offset + 16));
    return { length, command: "PROXY", source: { address: ip(0), port: body.readUInt16BE(32) }, destination: { address: ip(16), port: body.readUInt16BE(34) } };
  }
  // AF_UNSPEC or AF_UNIX: nothing we can use as a client address.
  return { length, command: "PROXY" };
}

function ipv6(bytes: Buffer): string {
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(bytes.readUInt16BE(i).toString(16));
  const full = groups.join(":");
  // Shorten the longest run of zero groups, as net and URLs print them.
  const runs = full.match(/(^|:)0(:0)+(:|$)/g);
  if (!runs) return full;
  const longest = runs.reduce((a, b) => (b.length > a.length ? b : a));
  return full.replace(longest, "::");
}

function parseV1(data: Buffer): ProxyHeader | "more" {
  const end = data.indexOf("\r\n", 0, "latin1");
  if (end < 0) {
    if (data.length >= V1_MAX) throw new ProxyHeaderError("PROXY v1 line too long");
    return "more";
  }
  const parts = data.subarray(0, end).toString("latin1").split(" ");
  const length = end + 2;
  if (parts[1] === "UNKNOWN") return { length, command: "PROXY" };
  if (parts.length !== 6 || (parts[1] !== "TCP4" && parts[1] !== "TCP6")) throw new ProxyHeaderError("malformed PROXY v1 line");
  const [, , source, destination, sourcePort, destinationPort] = parts;
  if (!net.isIP(source) || !net.isIP(destination)) throw new ProxyHeaderError("bad address in PROXY v1 line");
  return { length, command: "PROXY", source: { address: source, port: Number(sourcePort) }, destination: { address: destination, port: Number(destinationPort) } };
}

// ---- Client addresses ---------------------------------------------------------------------

/** Raw socket → the client address its PROXY header gave. */
const clientAddresses = new WeakMap<net.Socket, string>();

/**
 * The address of the client behind `socket`: from the PROXY header if a
 * trusted proxy sent one, otherwise the socket's peer. Works for the raw
 * socket and for the TLS socket wrapped around it.
 */
export function clientAddress(socket: net.Socket | undefined | null): string {
  if (!socket) return "unknown";
  const parent = (socket as net.Socket & { _parent?: net.Socket | null })._parent;
  return clientAddresses.get(socket) ?? (parent ? clientAddresses.get(parent) : undefined) ?? socket.remoteAddress ?? "unknown";
}

/** Records who is behind `socket`, when something other than a PROXY header told us. */
export function setClientAddress(socket: net.Socket, address: string): void {
  clientAddresses.set(socket, address);
}

/**
 * The address of the client that sent `req`. An HTTP (L7) reverse proxy ends
 * the client's connection and makes its own requests, so it can't use the
 * PROXY protocol: it names the client in a header instead (`header`, such as
 * x-real-ip). That's per request, not per socket, since such a proxy sends
 * different clients' requests down one kept-alive connection.
 *
 * Only configure a header that the proxy always sets itself, on a relay that
 * can't be reached around the proxy: otherwise anyone can claim any address.
 */
export function requestAddress(req: IncomingMessage, header: string | null): string {
  const value = header ? req.headers[header] : undefined;
  const address = typeof value === "string" ? value.trim() : "";
  return net.isIP(address) ? address : clientAddress(req.socket);
}

/** "10.0.0.0/8", "127.0.0.1", "::1": addresses and subnets whose PROXY headers are believed. */
export function trustList(entries: string[]): net.BlockList {
  const list = new net.BlockList();
  for (const entry of entries) {
    const [address, prefix] = entry.split("/");
    const family = net.isIPv6(address) ? "ipv6" : "ipv4";
    if (!net.isIP(address)) throw new Error(`PROXY_PROTOCOL: ${entry} is not an IP address or subnet`);
    if (prefix === undefined) list.addAddress(address, family);
    else list.addSubnet(address, Number(prefix), family);
  }
  return list;
}

function isTrusted(list: net.BlockList, address: string | undefined): boolean {
  if (!address) return false;
  const v4 = address.startsWith("::ffff:") ? address.slice(7) : address;
  return net.isIPv4(v4) ? list.check(v4, "ipv4") : list.check(address, "ipv6");
}

export interface ProxyStats {
  headers: number;
  local: number;
  rejected: number;
}

/**
 * Makes `server` (a net, tls, http, or https server) read a PROXY header from
 * trusted peers before its own protocol starts. Call it after every
 * "connection" listener is attached: they run once the header is consumed,
 * with any bytes after it put back on the socket for them.
 */
export function acceptProxyProtocol(server: net.Server, trusted: net.BlockList, log: (message: string) => void, stats: ProxyStats = { headers: 0, local: 0, rejected: 0 }): ProxyStats {
  const listeners = server.listeners("connection") as ((socket: net.Socket) => void)[];
  server.removeAllListeners("connection");
  const handOver = (socket: net.Socket, rest: Buffer) => {
    socket.pause();
    if (rest.length) socket.unshift(rest);
    for (const listener of listeners) listener.call(server, socket);
    // http reads through "data" events (resume them); TLS takes over the socket's handle and its buffer (leave it).
    if (socket.listenerCount("data") > 0) socket.resume();
  };
  server.on("connection", (socket: net.Socket) => {
    if (!isTrusted(trusted, socket.remoteAddress)) {
      for (const listener of listeners) listener.call(server, socket);
      return;
    }
    let buffered: Buffer = Buffer.alloc(0);
    const timer = setTimeout(() => fail("no complete PROXY header in time"), HEADER_TIMEOUT_MS);
    const fail = (why: string) => {
      clearTimeout(timer);
      socket.off("data", onData);
      stats.rejected++;
      log(`[proxy] dropped a connection from ${socket.remoteAddress}: ${why}`);
      socket.destroy();
    };
    const onData = (chunk: Buffer) => {
      buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk;
      let header: ProxyHeader | "more" | null;
      try {
        header = parseProxyHeader(buffered);
      } catch (error) {
        return fail((error as Error).message);
      }
      if (header === "more") return;
      clearTimeout(timer);
      socket.off("data", onData);
      if (header?.command === "LOCAL") stats.local++;
      else if (header?.source) {
        stats.headers++;
        clientAddresses.set(socket, header.source.address);
      }
      handOver(socket, header ? buffered.subarray(header.length) : buffered);
    };
    socket.on("data", onData);
    socket.once("close", () => clearTimeout(timer));
    socket.on("error", () => {});
  });
  return stats;
}
