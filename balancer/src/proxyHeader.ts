/**
 * Writes PROXY protocol v2 headers (HAProxy's spec): the first bytes the
 * balancer sends on each connection to a gateway, so the gateway learns the
 * real client address even though the TCP connection comes from here.
 * The gateway's side is server/src/transport/proxyProtocol.ts.
 *
 *   0                   12   13   14      16
 *   | signature (12)    |0x2X|fam | len   | addresses ... |
 *     \r\n\r\n\0\r\nQUIT\n
 *   0x21 = version 2, PROXY        0x20 = version 2, LOCAL (our own health checks)
 *   fam 0x11 = IPv4 over TCP (12 address bytes)   0x21 = IPv6 over TCP (36)
 */
import net from "node:net";

export const SIGNATURE = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a]);

export interface Endpoint {
  address: string;
  port: number;
}

/** A LOCAL header: "this connection is the proxy's own" (health checks). */
export function proxyLocal(): Buffer {
  return Buffer.concat([SIGNATURE, Buffer.from([0x20, 0x00, 0x00, 0x00])]);
}

/** A PROXY header for a client at `source` that connected to `destination`. */
export function proxyV2(source: Endpoint, destination: Endpoint): Buffer {
  let from = unmapV4(source.address);
  let to = unmapV4(destination.address);
  // Both addresses must be the same family: write a lone IPv4 one as IPv4-mapped IPv6.
  if (net.isIPv4(from) !== net.isIPv4(to)) {
    if (net.isIPv4(from)) from = `::ffff:${from}`;
    if (net.isIPv4(to)) to = `::ffff:${to}`;
  }
  const v4 = net.isIPv4(from);
  const body = Buffer.alloc(v4 ? 12 : 36);
  const size = v4 ? 4 : 16;
  (v4 ? ipv4Bytes(from) : ipv6Bytes(from)).copy(body, 0);
  (v4 ? ipv4Bytes(to) : ipv6Bytes(to)).copy(body, size);
  body.writeUInt16BE(source.port, size * 2);
  body.writeUInt16BE(destination.port, size * 2 + 2);
  const head = Buffer.from([0x21, v4 ? 0x11 : 0x21, 0, 0]);
  head.writeUInt16BE(body.length, 2);
  return Buffer.concat([SIGNATURE, head, body]);
}

function unmapV4(address: string): string {
  return address.startsWith("::ffff:") && net.isIPv4(address.slice(7)) ? address.slice(7) : address;
}

function ipv4Bytes(address: string): Buffer {
  return Buffer.from(address.split(".").map(Number));
}

function ipv6Bytes(address: string): Buffer {
  let text = address.split("%")[0]; // drop a zone id
  const bytes = Buffer.alloc(16);
  // An embedded IPv4 tail (::ffff:1.2.3.4) becomes two groups.
  const v4 = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const [a, b, c, d] = v4[1].split(".").map(Number);
    text = text.slice(0, -v4[1].length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = tail !== undefined && tail ? tail.split(":") : [];
  const groups = [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  groups.forEach((group, i) => bytes.writeUInt16BE(parseInt(group || "0", 16), i * 2));
  return bytes;
}
