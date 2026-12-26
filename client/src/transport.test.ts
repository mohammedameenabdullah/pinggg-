import assert from "node:assert/strict";
import net, { type AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { webSocketTransport } from "./transport.js";

/** A TCP server on a free port that does `onConnection` with everyone. */
async function listening(onConnection: (socket: net.Socket) => void): Promise<{ url: string; stop: () => void }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    onConnection(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/v2/ws`,
    stop: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

describe("a WebSocket that can't connect fails, so the client can try again", () => {
  async function failsWith(url: string, reason: RegExp, timeoutMs?: number): Promise<void> {
    const closes: string[] = [];
    await assert.rejects(webSocketTransport(url, timeoutMs)({ onFrame: () => {}, onClose: (why) => void closes.push(why) }), reason);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(closes.length, 1, "closed exactly once");
  }

  it("when nothing listens there", async () => {
    const { url, stop } = await listening(() => {});
    stop();
    await failsWith(url, /failed/);
  });

  it("when a proxy answers for a server that's down", async () => {
    const { url, stop } = await listening((socket) => socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"));
    await failsWith(url, /failed/).finally(stop);
  });

  it("when the connection opens but the upgrade is never answered", async () => {
    const { url, stop } = await listening(() => {});
    await failsWith(url, /connect timeout/, 200).finally(stop);
  });
});
