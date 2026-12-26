import assert from "node:assert/strict";
import httpClient from "node:http";
import net from "node:net";
import tls from "node:tls";
import { after, before, describe, it } from "node:test";
import { decodeFrame, encodeMessage, FrameDecoder, FrameType } from "@network-chat/protocol";
import { Harness, needsDatabase } from "../test-support/harness.js";
import { parseProxyHeader, PROXY_V2_SIGNATURE, ProxyHeaderError } from "./proxyProtocol.js";

/** A v2 header for a TCP/IPv4 client, built byte by byte as the spec lays it out. */
function v2(source: string, sourcePort: number, destination = "10.0.0.2", destinationPort = 443, command: "PROXY" | "LOCAL" = "PROXY"): Buffer {
  if (command === "LOCAL") return Buffer.concat([PROXY_V2_SIGNATURE, Buffer.from([0x20, 0x00, 0x00, 0x00])]);
  const body = Buffer.alloc(12);
  Buffer.from(source.split(".").map(Number)).copy(body, 0);
  Buffer.from(destination.split(".").map(Number)).copy(body, 4);
  body.writeUInt16BE(sourcePort, 8);
  body.writeUInt16BE(destinationPort, 10);
  return Buffer.concat([PROXY_V2_SIGNATURE, Buffer.from([0x21, 0x11, 0x00, 12]), body]);
}

describe("PROXY protocol parsing", () => {
  it("reads a v2 IPv4 header and says how many bytes it took", () => {
    const data = Buffer.concat([v2("203.0.113.7", 51234), Buffer.from([0x16, 0x03, 0x01])]);
    assert.deepEqual(parseProxyHeader(data), {
      length: 28,
      command: "PROXY",
      source: { address: "203.0.113.7", port: 51234 },
      destination: { address: "10.0.0.2", port: 443 },
    });
  });

  it("reads a v2 IPv6 header, skipping TLVs", () => {
    const body = Buffer.alloc(36 + 5);
    body[15] = 1; // ::1
    body.writeUInt16BE(0x2001, 16);
    body.writeUInt16BE(0x0db8, 18);
    body[31] = 2; // 2001:db8::2
    body.writeUInt16BE(40000, 32);
    body.writeUInt16BE(443, 34);
    body.set([0x04, 0x00, 0x02, 0xab, 0xcd], 36); // a TLV (type 4, length 2)
    const header = Buffer.concat([PROXY_V2_SIGNATURE, Buffer.from([0x21, 0x21, 0x00, body.length]), body]);
    assert.deepEqual(parseProxyHeader(header), {
      length: header.length,
      command: "PROXY",
      source: { address: "::1", port: 40000 },
      destination: { address: "2001:db8::2", port: 443 },
    });
  });

  it("reads LOCAL (a health check: no client address)", () => {
    assert.deepEqual(parseProxyHeader(v2("", 0, "", 0, "LOCAL")), { length: 16, command: "LOCAL" });
  });

  it("reads v1 text headers", () => {
    assert.deepEqual(parseProxyHeader(Buffer.from("PROXY TCP4 198.51.100.4 10.0.0.2 6000 443\r\nGET / HTTP/1.1\r\n")), {
      length: 43,
      command: "PROXY",
      source: { address: "198.51.100.4", port: 6000 },
      destination: { address: "10.0.0.2", port: 443 },
    });
    assert.deepEqual(parseProxyHeader(Buffer.from("PROXY UNKNOWN\r\n")), { length: 15, command: "PROXY" });
  });

  it("asks for more bytes until the header is complete, at any split", () => {
    const header = v2("192.0.2.1", 1);
    for (let n = 1; n < header.length; n++) assert.equal(parseProxyHeader(header.subarray(0, n)), "more", `at ${n} bytes`);
    assert.equal(parseProxyHeader(Buffer.from("PROXY TCP4 1.2.3.4")), "more");
  });

  it("knows TLS, HTTP, and even POST aren't headers", () => {
    assert.equal(parseProxyHeader(Buffer.from([0x16, 0x03, 0x01, 0x00])), null);
    assert.equal(parseProxyHeader(Buffer.from("GET / HTTP/1.1\r\n")), null);
    assert.equal(parseProxyHeader(Buffer.from("POST /v2/accounts")), null);
    assert.equal(parseProxyHeader(Buffer.from("PRO")), "more"); // could still be PROXY
  });

  it("rejects malformed headers", () => {
    const badVersion = v2("1.2.3.4", 1);
    badVersion[12] = 0x31;
    assert.throws(() => parseProxyHeader(badVersion), ProxyHeaderError);
    assert.throws(() => parseProxyHeader(Buffer.from("PROXY TCP4 not-an-ip 10.0.0.2 1 2\r\n")), ProxyHeaderError);
    assert.throws(() => parseProxyHeader(Buffer.from(`PROXY ${"x".repeat(120)}`)), ProxyHeaderError);
  });
});

describe("PROXY protocol at the gateway", { skip: needsDatabase }, () => {
  let h: Harness;
  before(async () => (h = await Harness.start({ rates: { registrationPerIp: [0.001, 1] } }, { proxyProtocol: ["127.0.0.1", "::1"] })));
  after(() => h.stop());

  function rawTls(header: Buffer | null): Promise<tls.TLSSocket> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(h.tcpPort, "127.0.0.1", () => {
        if (header) socket.write(header);
        const secure = tls.connect({ socket, ca: h.cert, servername: "localhost", ALPNProtocols: ["ncp/2"] }, () => resolve(secure));
        secure.once("error", reject);
      });
      socket.once("error", reject);
    });
  }

  function request(socket: tls.TLSSocket, bytes: Uint8Array): Promise<ReturnType<typeof decodeFrame>> {
    const decoder = new FrameDecoder();
    return new Promise((resolve) => {
      socket.on("data", (chunk: Buffer) => {
        const [frame] = decoder.push(chunk);
        if (frame) resolve(decodeFrame(frame));
      });
      socket.write(bytes);
    });
  }

  it("takes the client address from the header on the raw TLS port", async () => {
    const socket = await rawTls(v2("203.0.113.50", 40001));
    const welcome = await request(socket, encodeMessage(FrameType.HELLO, { versions: [2], clientName: "proxy-test", keepaliveHintMs: 0 }, 1));
    assert.equal(welcome?.type, FrameType.WELCOME);
    socket.write(encodeMessage(FrameType.AUTH, { accountId: 999n, deviceId: 1, signature: new Uint8Array(64) }, 2));
    await new Promise((resolve) => socket.once("close", resolve));
    assert.ok(h.logs.some((line) => line.includes("tcp 203.0.113.50") && line.includes("failed AUTH")), h.logs.slice(-5).join("\n"));
    assert.ok(h.server.proxyStats.headers >= 1);
  });

  it("still accepts a trusted peer that sends no header", async () => {
    const socket = await rawTls(null);
    const welcome = await request(socket, encodeMessage(FrameType.HELLO, { versions: [2], clientName: "proxy-test", keepaliveHintMs: 0 }, 1));
    assert.equal(welcome?.type, FrameType.WELCOME);
    socket.destroy();
  });

  /** An HTTP/1.1 request over a raw socket, optionally behind a PROXY header. */
  function http(header: Buffer | string | null, text: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(h.httpPort, "127.0.0.1", () => {
        socket.write(Buffer.concat([header ? Buffer.from(header) : Buffer.alloc(0), Buffer.from(text)]));
      });
      let response = "";
      socket.on("data", (chunk) => (response += chunk.toString("latin1")));
      socket.on("end", () => resolve(response));
      socket.on("error", reject);
    });
  }

  const register = "POST /v2/accounts HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";

  it("gives each client behind the proxy its own per-address limits over HTTP", async () => {
    const status = (response: string) => Number(response.split(" ")[1]);
    assert.equal(status(await http(v2("198.51.100.1", 1000, "10.0.0.2", 80), register)), 400, "first try from client 1: allowed (and rejected for its body)");
    assert.equal(status(await http(v2("198.51.100.1", 1001, "10.0.0.2", 80), register)), 429, "second try from client 1: limited");
    assert.equal(status(await http("PROXY TCP4 198.51.100.2 10.0.0.2 1002 80\r\n", register)), 400, "client 2 has its own bucket (v1 header)");
  });

  it("answers a LOCAL health check", async () => {
    const response = await http(v2("", 0, "", 0, "LOCAL"), "GET /v2/health HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
    assert.match(response, /^HTTP\/1\.1 200/);
    assert.ok(h.server.proxyStats.local >= 1);
  });

  it("drops a connection whose header is malformed", async () => {
    const rejected = h.server.proxyStats.rejected;
    const bad = v2("1.2.3.4", 1);
    bad[12] = 0x2f; // command 15
    assert.equal(await http(bad, "GET /v2/health HTTP/1.1\r\nHost: x\r\n\r\n"), "");
    assert.equal(h.server.proxyStats.rejected, rejected + 1);
  });
});

describe("a client address in a request header (an HTTP reverse proxy)", { skip: needsDatabase }, () => {
  const rates = { registrationPerIp: [0.001, 1] as const };

  /** Asks to register (with a useless body), as a proxy passing on `client`'s request would. */
  function register(h: Harness, agent: httpClient.Agent, client: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const headers = { "Content-Type": "application/json", "Content-Length": 2, "X-Real-IP": client };
      const req = httpClient.request({ host: "127.0.0.1", port: h.httpPort, method: "POST", path: "/v2/accounts", agent, headers }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", reject);
      req.end("{}");
    });
  }

  it("tells clients apart even when the proxy sends them all down one connection", async () => {
    const h = await Harness.start({ rates }, { clientIpHeader: "x-real-ip" });
    const agent = new httpClient.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      assert.equal(await register(h, agent, "198.51.100.1"), 400, "client 1's first try is allowed (and refused for its body)");
      assert.equal(await register(h, agent, "198.51.100.1"), 429, "client 1 is over its limit");
      assert.equal(await register(h, agent, "2001:db8::2"), 400, "client 2 isn't");
      assert.equal(h.server.httpConnections, 1);
      assert.equal(await register(h, agent, "not an address"), 400, "anything else counts as the proxy itself");
      assert.equal(await register(h, agent, "198.51.100.3, 198.51.100.4"), 429);
    } finally {
      agent.destroy();
      await h.stop();
    }
  });

  it("gives a WebSocket session its client's address", async () => {
    const h = await Harness.start({}, { clientIpHeader: "x-real-ip" });
    try {
      const socket = await new Promise<net.Socket>((resolve, reject) => {
        const headers = { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Protocol": "ncp.v2", "X-Real-IP": "198.51.100.7" };
        const req = httpClient.request({ host: "127.0.0.1", port: h.httpPort, path: "/v2/ws", headers });
        req.on("upgrade", (_res, upgraded) => resolve(upgraded as net.Socket));
        req.on("error", reject);
        req.end();
      });
      const { sessions } = h.server as unknown as { sessions: Set<{ channel: { remoteAddress: string } }> };
      assert.deepEqual([...sessions].map((session) => session.channel.remoteAddress), ["198.51.100.7"]);
      socket.destroy();
    } finally {
      await h.stop();
    }
  });

  it("ignores the header unless it's configured, so nobody can pose as someone else", async () => {
    const h = await Harness.start({ rates });
    const agent = new httpClient.Agent({ keepAlive: true });
    try {
      assert.equal(await register(h, agent, "198.51.100.1"), 400);
      assert.equal(await register(h, agent, "198.51.100.2"), 429, "same connection, same client");
    } finally {
      agent.destroy();
      await h.stop();
    }
  });
});
