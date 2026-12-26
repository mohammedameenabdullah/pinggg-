import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { after, before, describe, it } from "node:test";
import tls from "node:tls";
import { concatBytes, encodeFrame, FrameDecoder, type Frame, type FrameError } from "@network-chat/protocol";
import { generate } from "selfsigned";
import type { FrameChannel } from "./channel.js";
import { attachWebSocket, listenTcp, NCP_ALPN } from "./listeners.js";

const MAX = 64 * 1024;

/** Collects channels as listeners hand them over. */
function channelQueue() {
  const ready: FrameChannel[] = [];
  const waiting: ((channel: FrameChannel) => void)[] = [];
  return {
    count: () => ready.length + total.handed,
    push(channel: FrameChannel) {
      total.handed++;
      const waiter = waiting.shift();
      if (waiter) waiter(channel);
      else ready.push(channel);
    },
    next: () => new Promise<FrameChannel>((resolve) => (ready.length ? resolve(ready.shift()!) : waiting.push(resolve))),
  };
}
const total = { handed: 0 };

const nextFrameError = (channel: FrameChannel) => new Promise<FrameError>((resolve) => channel.on("frameError", resolve));

function framesFrom(channel: FrameChannel, count: number): Promise<Frame[]> {
  const frames: Frame[] = [];
  return new Promise((resolve) =>
    channel.on("frame", (frame) => {
      frames.push(frame);
      if (frames.length === count) resolve(frames);
    }),
  );
}

const sample = [encodeFrame(0x10, 1, Uint8Array.of(1, 2, 3)), encodeFrame(0x13, 2), encodeFrame(0x15, 3, new Uint8Array(5000).fill(7))];

// ---- TLS -----------------------------------------------------------------------------

let cert: string;
let tlsServer: tls.Server;
let tlsPort: number;
const tlsChannels = channelQueue();
const openSockets = new Set<Socket>();

before(async () => {
  const pems = await generate([{ name: "commonName", value: "ncp test" }], {
    keyType: "ec",
    curve: "P-256",
    algorithm: "sha256",
    extensions: [{ name: "subjectAltName", altNames: [{ type: 2, value: "localhost" }, { type: 7, ip: "127.0.0.1" }] }],
  });
  cert = pems.cert;
  tlsServer = await listenTcp({ host: "127.0.0.1", port: 0, cert: pems.cert, key: pems.private, maxFrameBytes: MAX, onChannel: (channel) => tlsChannels.push(channel) });
  tlsServer.on("connection", (socket: Socket) => {
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
  });
  tlsPort = (tlsServer.address() as AddressInfo).port;
});

after(() => {
  for (const socket of openSockets) socket.destroy();
  tlsServer.close();
});

function connectTls(options: tls.ConnectionOptions = {}): tls.TLSSocket {
  const socket = tls.connect({ host: "127.0.0.1", port: tlsPort, ca: cert, servername: "localhost", ALPNProtocols: [NCP_ALPN], ...options });
  openSockets.add(socket);
  socket.on("close", () => openSockets.delete(socket));
  return socket;
}

describe("NCP over TLS", () => {
  it("negotiates TLS 1.3 and ALPN ncp/2, then carries frames both ways", async () => {
    const client = connectTls();
    await once(client, "secureConnect");
    assert.equal(client.getProtocol(), "TLSv1.3");
    assert.equal(client.alpnProtocol, NCP_ALPN);
    const channel = await tlsChannels.next();
    assert.equal(channel.transport, "tcp");

    const received = framesFrom(channel, 3);
    client.write(concatBytes(...sample)); // three frames in one write
    assert.deepEqual((await received).map((frame) => frame.id), [1, 2, 3]);

    const decoder = new FrameDecoder(MAX);
    const echoed: Frame[] = [];
    const done = new Promise<void>((resolve) =>
      client.on("data", (chunk: Buffer) => {
        echoed.push(...decoder.push(chunk));
        if (echoed.length === 3) resolve();
      }),
    );
    for (const frame of sample) channel.send(frame);
    await done;
    assert.deepEqual(echoed.map((frame) => frame.type), [0x10, 0x13, 0x15]);
    assert.equal(echoed[2].payload.length, 5000);
    client.end();
  });

  it("reassembles a frame written one byte at a time (one TLS record per byte)", async () => {
    const client = connectTls();
    await once(client, "secureConnect");
    const channel = await tlsChannels.next();
    const received = framesFrom(channel, 1);
    for (const byte of sample[2]) {
      client.write(Uint8Array.of(byte));
      if (byte % 64 === 0) await new Promise((resolve) => setImmediate(resolve)); // let records go out separately
    }
    const [frame] = await received;
    assert.equal(frame.id, 3);
    assert.equal(frame.payload.length, 5000);
    client.end();
  });

  it("reports an oversized frame from its length field alone", async () => {
    const client = connectTls();
    await once(client, "secureConnect");
    const channel = await tlsChannels.next();
    const failure = nextFrameError(channel);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(MAX); // 4 + MAX > MAX
    client.write(header);
    assert.equal((await failure).code, "FRAME_TOO_LARGE");
    client.destroy();
  });

  it("refuses a client that negotiates a different application protocol", async () => {
    const before = total.handed;
    const client = connectTls({ ALPNProtocols: ["h2"] });
    const [error] = await once(client, "error");
    assert.match(String(error), /no_application_protocol|ALPN|alert/i);
    assert.equal(total.handed, before);
  });

  it("drops a client that offers no ALPN at all", async () => {
    const before = total.handed;
    const client = connectTls({ ALPNProtocols: undefined });
    client.on("error", () => {});
    await once(client, "close");
    assert.equal(total.handed, before);
  });

  it("refuses TLS 1.2", async () => {
    const client = connectTls({ maxVersion: "TLSv1.2" });
    const [error] = await once(client, "error");
    assert.match(String(error), /version|protocol/i);
  });
});

// ---- WebSocket -------------------------------------------------------------------------

describe("NCP over WebSocket", () => {
  let httpServer: http.Server;
  let port: number;
  const wsChannels = channelQueue();
  const sockets = new Set<Socket>();

  before(async () => {
    httpServer = http.createServer((_req, res) => res.writeHead(404).end());
    httpServer.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    attachWebSocket(httpServer, { maxFrameBytes: MAX, onChannel: (channel) => wsChannels.push(channel) });
    httpServer.listen(0, "127.0.0.1");
    await once(httpServer, "listening");
    port = (httpServer.address() as AddressInfo).port;
  });

  after(() => {
    for (const socket of sockets) socket.destroy();
    httpServer.close();
  });

  async function open(path = "/v2/ws"): Promise<WebSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, ["ncp.v2"]);
    ws.binaryType = "arraybuffer";
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", () => reject(new Error("failed to open")), { once: true });
    });
    return ws;
  }

  it("carries one frame per message in both directions", async () => {
    const ws = await open();
    const channel = await wsChannels.next();
    assert.equal(channel.transport, "websocket");
    const received = framesFrom(channel, 1);
    ws.send(sample[0]);
    assert.equal((await received)[0].id, 1);

    const reply = new Promise<Uint8Array>((resolve) => ws.addEventListener("message", (event) => resolve(new Uint8Array(event.data as ArrayBuffer)), { once: true }));
    channel.send(sample[2]);
    const [frame] = new FrameDecoder(MAX).push(await reply);
    assert.equal(frame.id, 3);
    ws.close();
  });

  it("rejects a message that holds two frames", async () => {
    const ws = await open();
    const channel = await wsChannels.next();
    const failure = nextFrameError(channel);
    ws.send(concatBytes(sample[0], sample[1]));
    assert.equal((await failure).code, "BAD_FRAME");
    ws.close();
  });

  it("rejects a message that holds half a frame", async () => {
    const ws = await open();
    const channel = await wsChannels.next();
    const failure = nextFrameError(channel);
    ws.send(sample[2].subarray(0, 100));
    assert.equal((await failure).code, "BAD_FRAME");
    ws.close();
  });

  it("answers 404 for other paths", async () => {
    await assert.rejects(open("/elsewhere"));
  });
});
