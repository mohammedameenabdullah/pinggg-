import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import {
  acceptKey,
  acceptWebSocket,
  CloseCode,
  encodeWebSocketFrame,
  Opcode,
  WebSocketFrameParser,
  WebSocketProtocolError,
  type WebSocketConnection,
  type WebSocketFrame,
} from "./websocket.js";

const MAX = 1024 * 1024;
const mask = () => randomBytes(4);

function closePayload(code: number, reason = ""): Buffer {
  const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
  payload.writeUInt16BE(code, 0);
  payload.write(reason, 2);
  return payload;
}

describe("handshake key", () => {
  it("matches the worked example in RFC 6455 §1.3", () => {
    assert.equal(acceptKey("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
  });
});

describe("WebSocketFrameParser", () => {
  it("decodes masked frames of every length encoding (7-bit, 16-bit, 64-bit)", () => {
    for (const size of [0, 1, 125, 126, 65535, 65536, 200_000]) {
      const payload = randomBytes(size);
      const [frame] = new WebSocketFrameParser(MAX).push(encodeWebSocketFrame(Opcode.BINARY, payload, { maskKey: mask() }));
      assert.equal(frame.opcode, Opcode.BINARY);
      assert.ok(frame.fin);
      assert.deepEqual(frame.payload, payload, `size ${size}`);
    }
  });

  it("reassembles frames split at every byte boundary", () => {
    const bytes = Buffer.concat([
      encodeWebSocketFrame(Opcode.BINARY, randomBytes(300), { maskKey: mask() }),
      encodeWebSocketFrame(Opcode.PING, Buffer.from("hi"), { maskKey: mask() }),
    ]);
    for (let split = 0; split <= bytes.length; split++) {
      const parser = new WebSocketFrameParser(MAX);
      const frames = [...parser.push(bytes.subarray(0, split)), ...parser.push(bytes.subarray(split))];
      assert.deepEqual(frames.map((frame) => frame.opcode), [Opcode.BINARY, Opcode.PING]);
    }
  });

  const rejects = (bytes: Buffer, code: number, pattern: RegExp) =>
    assert.throws(() => new WebSocketFrameParser(1000).push(bytes), (error: WebSocketProtocolError) => error.closeCode === code && pattern.test(error.message));

  it("rejects unmasked client frames", () => rejects(encodeWebSocketFrame(Opcode.BINARY, Buffer.from("x")), CloseCode.PROTOCOL_ERROR, /masked/));
  it("rejects RSV bits without an extension", () => {
    const frame = encodeWebSocketFrame(Opcode.BINARY, Buffer.from("x"), { maskKey: mask() });
    frame[0] |= 0x40;
    rejects(frame, CloseCode.PROTOCOL_ERROR, /RSV/);
  });
  it("rejects reserved opcodes", () => rejects(encodeWebSocketFrame(0x3, Buffer.alloc(0), { maskKey: mask() }), CloseCode.PROTOCOL_ERROR, /opcode/));
  it("rejects fragmented control frames", () => rejects(encodeWebSocketFrame(Opcode.PING, Buffer.alloc(0), { fin: false, maskKey: mask() }), CloseCode.PROTOCOL_ERROR, /fragmented/));
  it("rejects control frames over 125 bytes", () => rejects(encodeWebSocketFrame(Opcode.PING, Buffer.alloc(126), { maskKey: mask() }), CloseCode.PROTOCOL_ERROR, /125/));
  it("rejects lengths that aren't minimally encoded", () => {
    const frame = Buffer.concat([Buffer.from([0x82, 0x80 | 126, 0x00, 0x05]), mask(), Buffer.alloc(5)]);
    rejects(frame, CloseCode.PROTOCOL_ERROR, /minimally/);
  });
  it("rejects an oversized frame from its header alone, before the payload arrives", () => {
    const header = Buffer.from([0x82, 0x80 | 126, 0x0f, 0xa0]); // declares 4000 bytes, limit is 1000
    rejects(header, CloseCode.MESSAGE_TOO_BIG, /limit/);
  });
});

// ---- Against a real HTTP server ------------------------------------------------------

let server: http.Server;
let port: number;
const accepted: WebSocketConnection[] = [];
// Upgraded sockets leave the HTTP server's bookkeeping, so closeAllConnections()
// doesn't see them: track every socket so teardown can't leave one open.
const sockets = new Set<net.Socket>();

before(async () => {
  server = http.createServer((_req, res) => res.writeHead(404).end());
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (req, socket, head) => {
    if (req.url !== "/v2/ws") return socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
    const ws = acceptWebSocket(req, socket, head, { protocol: "ncp.v2", maxMessageBytes: MAX });
    if (!ws) return;
    accepted.push(ws);
    ws.on("message", (message: Buffer) => ws.send(message)); // echo
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  port = (server.address() as AddressInfo).port;
});

after(async () => {
  for (const socket of sockets) socket.destroy();
  for (const socket of clientSockets) socket.destroy();
  server.close();
});

function openClient(protocols: string[] = ["ncp.v2"]): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v2/ws`, protocols);
  ws.binaryType = "arraybuffer";
  return new Promise((resolve, reject) => {
    ws.addEventListener("open", () => resolve(ws), { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket failed to open")), { once: true });
  });
}

const nextMessage = (ws: WebSocket) =>
  new Promise<Buffer>((resolve) => ws.addEventListener("message", (event) => resolve(Buffer.from(event.data as ArrayBuffer)), { once: true }));
const closeEvent = (ws: WebSocket) => new Promise<CloseEvent>((resolve) => ws.addEventListener("close", resolve, { once: true }));

describe("interop with Node's built-in WebSocket client (undici)", () => {
  it("negotiates the ncp.v2 subprotocol", async () => {
    const ws = await openClient();
    assert.equal(ws.protocol, "ncp.v2");
    ws.close();
    await closeEvent(ws);
  });

  it("echoes binary messages of every length encoding", async () => {
    const ws = await openClient();
    for (const size of [1, 125, 126, 65535, 65536, 300_000]) {
      const data = randomBytes(size);
      const reply = nextMessage(ws);
      ws.send(data);
      assert.deepEqual(await reply, data, `size ${size}`);
    }
    ws.close();
    await closeEvent(ws);
  });

  it("answers the server's ping with a pong carrying the same payload", async () => {
    const ws = await openClient();
    const serverSide = accepted.at(-1)!;
    const pong = once(serverSide, "pong");
    serverSide.ping(Buffer.from("are you there"));
    const [payload] = await pong;
    assert.equal(payload.toString(), "are you there");
    ws.close();
    await closeEvent(ws);
  });

  it("completes a client-initiated closing handshake with the client's code", async () => {
    const ws = await openClient();
    const serverSide = accepted.at(-1)!;
    const serverClosed = once(serverSide, "close");
    const clientClosed = closeEvent(ws); // listen first: the client's close event fires before the server's
    ws.close(4001, "bye now");
    const [code, reason] = await serverClosed;
    assert.equal(code, 4001);
    assert.equal(reason, "bye now");
    assert.equal((await clientClosed).code, 4001);
  });

  it("closes with 1003 when sent a text message", async () => {
    const ws = await openClient();
    const closed = closeEvent(ws);
    ws.send("text isn't part of ncp.v2");
    assert.equal((await closed).code, CloseCode.UNSUPPORTED_DATA);
  });

  it("refuses a handshake that doesn't offer ncp.v2", async () => {
    await assert.rejects(openClient(["chat"]));
  });
});

// ---- Raw sockets: the cases a well-behaved client never produces -------------------

interface RawClient {
  status: number;
  headers: string;
  send(bytes: Buffer): void;
  nextFrame(): Promise<WebSocketFrame>;
  ended: Promise<void>;
}

const clientSockets = new Set<net.Socket>();

function rawClient(options: { version?: string; firstFrames?: Buffer } = {}): Promise<RawClient> {
  const socket = net.connect(port, "127.0.0.1");
  clientSockets.add(socket);
  const request =
    "GET /v2/ws HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
    `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: ${options.version ?? "13"}\r\n` +
    "Sec-WebSocket-Protocol: ncp.v2\r\n\r\n";
  // Sending frames in the same write as the request exercises the server's `head` handling.
  socket.write(Buffer.concat([Buffer.from(request), options.firstFrames ?? Buffer.alloc(0)]));

  const parser = new WebSocketFrameParser(MAX, false);
  const frames: WebSocketFrame[] = [];
  const waiting: ((frame: WebSocketFrame) => void)[] = [];
  const deliver = (chunk: Buffer) => {
    for (const frame of parser.push(chunk)) {
      const waiter = waiting.shift();
      if (waiter) waiter(frame);
      else frames.push(frame);
    }
  };
  const ended = new Promise<void>((resolve) => socket.on("close", () => resolve()));

  return new Promise((resolve) => {
    let header = Buffer.alloc(0);
    let handshakeDone = false;
    socket.on("data", (chunk: Buffer) => {
      if (handshakeDone) return deliver(chunk);
      header = Buffer.concat([header, chunk]);
      const end = header.indexOf("\r\n\r\n");
      if (end < 0) return;
      handshakeDone = true;
      const head = header.subarray(0, end).toString();
      resolve({
        status: Number(head.split(" ")[1]),
        headers: head,
        send: (bytes) => socket.write(bytes),
        nextFrame: () => new Promise((done) => (frames.length ? done(frames.shift()!) : waiting.push(done))),
        ended,
      });
      deliver(header.subarray(end + 4));
    });
  });
}

describe("raw-socket protocol cases", () => {
  it("handles frames that arrive in the same packet as the handshake request", async () => {
    const client = await rawClient({ firstFrames: encodeWebSocketFrame(Opcode.BINARY, Buffer.from("early"), { maskKey: mask() }) });
    assert.equal(client.status, 101);
    const echo = await client.nextFrame();
    assert.equal(echo.payload.toString(), "early");
  });

  it("reassembles a fragmented message and answers a ping sent between its fragments", async () => {
    const client = await rawClient();
    client.send(encodeWebSocketFrame(Opcode.BINARY, Buffer.from("frag-"), { fin: false, maskKey: mask() }));
    client.send(encodeWebSocketFrame(Opcode.PING, Buffer.from("mid"), { maskKey: mask() }));
    client.send(encodeWebSocketFrame(Opcode.CONTINUATION, Buffer.from("ment-"), { fin: false, maskKey: mask() }));
    client.send(encodeWebSocketFrame(Opcode.CONTINUATION, Buffer.from("ed"), { maskKey: mask() }));
    const pong = await client.nextFrame();
    assert.equal(pong.opcode, Opcode.PONG);
    assert.equal(pong.payload.toString(), "mid");
    const message = await client.nextFrame();
    assert.equal(message.opcode, Opcode.BINARY);
    assert.equal(message.payload.toString(), "frag-ment-ed");
  });

  it("fails the connection with 1002 on a continuation frame that continues nothing", async () => {
    const client = await rawClient();
    client.send(encodeWebSocketFrame(Opcode.CONTINUATION, Buffer.from("orphan"), { maskKey: mask() }));
    const close = await client.nextFrame();
    assert.equal(close.opcode, Opcode.CLOSE);
    assert.equal(close.payload.readUInt16BE(0), CloseCode.PROTOCOL_ERROR);
    await client.ended;
  });

  it("fails the connection with 1002 on an unmasked frame", async () => {
    const client = await rawClient();
    client.send(encodeWebSocketFrame(Opcode.BINARY, Buffer.from("no mask")));
    const close = await client.nextFrame();
    assert.equal(close.payload.readUInt16BE(0), CloseCode.PROTOCOL_ERROR);
  });

  it("fails with 1009 as soon as a frame header declares more than the limit", async () => {
    const client = await rawClient();
    const header = Buffer.alloc(10);
    header[0] = 0x82;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(MAX + 1), 2);
    client.send(Buffer.concat([header, mask()])); // no payload follows
    const close = await client.nextFrame();
    assert.equal(close.payload.readUInt16BE(0), CloseCode.MESSAGE_TOO_BIG);
  });

  it("echoes the close code of a client-initiated close and then ends TCP", async () => {
    const client = await rawClient();
    client.send(encodeWebSocketFrame(Opcode.CLOSE, closePayload(1000, "done"), { maskKey: mask() }));
    const close = await client.nextFrame();
    assert.equal(close.opcode, Opcode.CLOSE);
    assert.equal(close.payload.readUInt16BE(0), 1000);
    await client.ended;
  });

  it("rejects a close frame with an invalid status code", async () => {
    const client = await rawClient();
    client.send(encodeWebSocketFrame(Opcode.CLOSE, closePayload(1005), { maskKey: mask() }));
    const close = await client.nextFrame();
    assert.equal(close.payload.readUInt16BE(0), CloseCode.PROTOCOL_ERROR);
  });

  it("answers an unsupported protocol version with 426 and the version it speaks", async () => {
    const client = await rawClient({ version: "8" });
    assert.equal(client.status, 426);
    assert.match(client.headers, /Sec-WebSocket-Version: 13/);
  });
});
