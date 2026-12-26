import assert from "node:assert/strict";
import net from "node:net";
import { after, afterEach, describe, it } from "node:test";
import { L4Balancer, type BalancerOptions } from "./balancer.js";
import { proxyLocal, proxyV2, SIGNATURE } from "./proxyHeader.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (condition: () => boolean, what: string, timeoutMs = 5_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
};

/** Reads a v2 header off the front of a connection: just enough of the spec for these tests. */
function readHeader(data: Buffer): { length: number; source: string } | null {
  if (data.length < 16) return null;
  assert.ok(data.subarray(0, 12).equals(SIGNATURE), "starts with the PROXY v2 signature");
  const length = 16 + data.readUInt16BE(14);
  if (data.length < length) return null;
  if ((data[12] & 0x0f) === 0) return { length, source: "LOCAL" };
  const family = data[13] >> 4;
  const source = family === 1 ? `${[...data.subarray(16, 20)].join(".")}:${data.readUInt16BE(24)}` : `ipv6:${data.readUInt16BE(48)}`;
  return { length, source };
}

/**
 * A stand-in gateway: "tcp" greets with its name and the client address from
 * the PROXY header, then echoes; "http" answers health checks with `health`.
 */
class FakeGateway {
  health: { status: number; body: string } = { status: 200, body: '{"ok":true}' };
  readonly sockets = new Set<net.Socket>();
  readonly clients: string[] = [];
  checks = 0;
  tcp = net.createServer({ allowHalfOpen: true }, (socket) => this.serveTcp(socket));
  http = net.createServer((socket) => this.serveHttp(socket));
  tcpPort = 0;
  httpPort = 0;

  constructor(readonly name: string) {}

  async start(tcpPort = 0, httpPort = 0): Promise<this> {
    this.tcpPort = await listen(this.tcp, tcpPort);
    this.httpPort = await listen(this.http, httpPort);
    return this;
  }

  private serveTcp(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    socket.on("error", () => {});
    let buffered = Buffer.alloc(0);
    let header: { length: number; source: string } | null = null;
    socket.on("data", (chunk: Buffer) => {
      if (header) return void socket.write(chunk);
      buffered = Buffer.concat([buffered, chunk]);
      header = readHeader(buffered);
      if (!header) return;
      this.clients.push(header.source);
      socket.write(`${this.name} ${header.source}\n`);
      const rest = buffered.subarray(header.length);
      if (rest.length) socket.write(rest);
    });
    // Half-close: when the client is done sending, answer once more, then close.
    socket.on("end", () => socket.end("bye\n"));
  }

  private serveHttp(socket: net.Socket): void {
    socket.on("error", () => {});
    let text = "";
    socket.on("data", (chunk: Buffer) => {
      text += chunk.toString("latin1");
      if (!text.includes("\r\n\r\n")) return;
      this.checks++;
      assert.equal(readHeader(Buffer.from(text, "latin1"))?.source, "LOCAL", "health checks say LOCAL");
      const { status, body } = this.health;
      socket.end(`HTTP/1.1 ${status} X\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
    });
  }

  /** Stops listening on the client port only: health checks still pass, connects are refused. */
  async closeTcp(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.tcp.close(() => resolve()));
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await Promise.all([new Promise((r) => this.tcp.close(r)), new Promise((r) => this.http.close(r))]);
  }

  get backend() {
    return { name: this.name, host: "127.0.0.1", ports: { tcp: this.tcpPort, http: this.httpPort } };
  }
}

function listen(server: net.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port));
  });
}

type Client = { socket: net.Socket; gateway: string; source: string; lines: string[] };

/** A client connection through the balancer; resolves once the gateway's greeting arrives. */
async function connect(port: number): Promise<Client> {
  const socket = net.connect({ port, host: "127.0.0.1", allowHalfOpen: true });
  const lines: string[] = [];
  let partial = "";
  socket.on("data", (chunk) => {
    partial += chunk.toString();
    const parts = partial.split("\n");
    partial = parts.pop()!;
    lines.push(...parts);
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  let closed = false;
  socket.once("end", () => (closed = true));
  socket.once("close", () => (closed = true));
  await until(() => lines.length > 0 || closed, "a greeting");
  if (!lines.length) throw new Error("closed without a greeting");
  const [gateway, source] = lines.shift()!.split(" ");
  return { socket, gateway, source, lines };
}

describe("PROXY v2 headers", () => {
  it("encodes IPv4, IPv6, mixed families, and LOCAL", () => {
    const v4 = proxyV2({ address: "203.0.113.7", port: 51234 }, { address: "10.0.0.2", port: 443 });
    assert.equal(v4.toString("hex"), `${SIGNATURE.toString("hex")}2111000ccb007107` + `0a000002` + `c822` + `01bb`);
    const v6 = proxyV2({ address: "2001:db8::1", port: 1 }, { address: "::1", port: 2 });
    assert.equal(v6.length, 16 + 36);
    assert.equal(v6.subarray(16, 32).toString("hex"), "20010db8000000000000000000000001");
    const mixed = proxyV2({ address: "::ffff:192.0.2.1", port: 1 }, { address: "::1", port: 2 });
    assert.equal(mixed[13], 0x21, "IPv4-mapped source with an IPv6 destination: both IPv6");
    assert.equal(mixed.subarray(16, 32).toString("hex"), "00000000000000000000ffffc0000201");
    const unmapped = proxyV2({ address: "::ffff:192.0.2.1", port: 1 }, { address: "::ffff:10.0.0.2", port: 2 });
    assert.equal(unmapped[13], 0x11, "both IPv4-mapped: plain IPv4");
    assert.equal(proxyLocal().toString("hex"), `${SIGNATURE.toString("hex")}20000000`);
  });
});

describe("L4 balancer", () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!().catch(() => {});
  });
  after(async () => {});

  async function setup(gatewayCount: number, options: Partial<BalancerOptions> = {}) {
    const gateways = await Promise.all(Array.from({ length: gatewayCount }, (_, i) => new FakeGateway(`gw${i + 1}`).start()));
    const balancer = new L4Balancer({
      frontends: [{ name: "ncp", host: "127.0.0.1", port: 0, target: "tcp" }],
      backends: gateways.map((gateway) => gateway.backend),
      check: { port: "http", path: "/v2/health", intervalMs: 50, timeoutMs: 500, rise: 2, fall: 2 },
      slowStartMs: 0,
      log: () => {},
      ...options,
    });
    const { ncp } = await balancer.start();
    cleanups.push(() => Promise.all(gateways.map((gateway) => gateway.stop())));
    cleanups.push(() => balancer.stop());
    await until(() => [...balancer.backends.values()].every((backend) => backend.state === "up"), "every gateway up");
    return { balancer, gateways, port: ncp };
  }

  it("relays bytes both ways and tells the gateway the client's real address", async () => {
    const { port } = await setup(1);
    const client = await connect(port);
    assert.equal(client.source, `127.0.0.1:${client.socket.localPort}`, "the client's own address and port, not the balancer's");
    client.socket.write("ping\n");
    await until(() => client.lines.includes("ping"), "the echo");
    client.socket.destroy();
  });

  it("passes a half-close through: the client's FIN reaches the gateway, which can still answer", async () => {
    const { port } = await setup(1);
    const client = await connect(port);
    client.socket.end(); // FIN: done sending, still reading
    await until(() => client.lines.includes("bye"), "the gateway's answer after the FIN");
  });

  it("sends each connection to the gateway with the fewest", async () => {
    const { balancer, port } = await setup(2);
    const clients: Client[] = [];
    for (let i = 0; i < 10; i++) clients.push(await connect(port));
    const count = (name: string) => clients.filter((client) => client.gateway === name && !client.socket.destroyed).length;
    assert.deepEqual([count("gw1"), count("gw2")], [5, 5]);
    // gw1's clients leave: the next ones fill gw1 back up instead of alternating.
    for (const client of clients.filter((c) => c.gateway === "gw1").slice(0, 4)) client.socket.destroy();
    await until(() => balancer.backends.get("gw1")!.active === 1, "gw1 to have one left");
    const more: Client[] = [];
    for (let i = 0; i < 4; i++) more.push(await connect(port));
    assert.deepEqual(more.map((client) => client.gateway), ["gw1", "gw1", "gw1", "gw1"]);
    for (const client of [...clients, ...more]) client.socket.destroy();
  });

  it("ramps a newly started gateway up slowly instead of handing it the whole herd", async () => {
    const { balancer, port } = await setup(1, { slowStartMs: 3_000 });
    const old: Client[] = [];
    for (let i = 0; i < 20; i++) old.push(await connect(port));
    const late = await new FakeGateway("gw2").start();
    cleanups.push(() => late.stop());
    balancer.addBackend(late.backend);
    await until(() => balancer.backends.get("gw2")!.state === "up", "gw2 up");
    const herd: Client[] = [];
    for (let i = 0; i < 10; i++) herd.push(await connect(port));
    const toNew = herd.filter((client) => client.gateway === "gw2").length;
    assert.ok(toNew >= 1 && toNew <= 4, `the new gateway got ${toNew} of 10 (without slow start, all 10)`);
    for (const client of [...old, ...herd]) client.socket.destroy();
  });

  it("stops sending new connections to a draining gateway, and keeps its existing ones", async () => {
    const { balancer, gateways, port } = await setup(2);
    const first = await connect(port);
    const draining = gateways.find((gateway) => gateway.name === first.gateway)!;
    draining.health = { status: 503, body: '{"ok":false,"draining":true}' };
    await until(() => balancer.backends.get(draining.name)!.state === "drain", "drain state");
    for (let i = 0; i < 4; i++) {
      const client = await connect(port);
      assert.notEqual(client.gateway, draining.name);
      client.socket.destroy();
    }
    first.socket.write("still here\n");
    await until(() => first.lines.includes("still here"), "the existing connection still works");
    first.socket.destroy();
  });

  it("takes a gateway out after `fall` failed checks and back after `rise` good ones", async () => {
    const { balancer, gateways } = await setup(2);
    const [gw1] = gateways;
    gw1.health = { status: 500, body: "" };
    await until(() => balancer.backends.get("gw1")!.state === "down", "gw1 down");
    assert.equal(balancer.pick()?.name, "gw2");
    gw1.health = { status: 200, body: "{}" };
    await until(() => balancer.backends.get("gw1")!.state === "up", "gw1 up again");
  });

  it("redispatches a client whose gateway refuses the connection, and marks that gateway down at once", async () => {
    const { balancer, gateways, port } = await setup(2, { check: { port: "http", path: "/v2/health", intervalMs: 60_000, timeoutMs: 500, rise: 2, fall: 2 } });
    await gateways[0].closeTcp(); // crashed listener; health checks (now rare) haven't noticed
    const clients: Client[] = [];
    for (let i = 0; i < 4; i++) clients.push(await connect(port));
    assert.deepEqual(clients.map((client) => client.gateway), ["gw2", "gw2", "gw2", "gw2"]);
    assert.equal(balancer.backends.get("gw1")!.state, "down");
    assert.ok(balancer.backends.get("gw1")!.failedConnects >= 1);
    assert.equal(balancer.frontends[0].rejected, 0, "no client was turned away");
    for (const client of clients) client.socket.destroy();
  });

  it("turns clients away when no gateway is up", async () => {
    const { balancer, gateways, port } = await setup(1);
    gateways[0].health = { status: 500, body: "" };
    await until(() => balancer.backends.get("gw1")!.state === "down", "gw1 down");
    await assert.rejects(connect(port));
    assert.equal(balancer.frontends[0].rejected, 1);
  });
});
