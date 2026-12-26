import assert from "node:assert/strict";
import net from "node:net";
import { after, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { RespClient } from "./client.js";
import { KvEngine } from "./engine.js";
import { LocalKv } from "./local.js";
import { RespError, Status } from "./resp.js";
import { RespServer } from "./server.js";

const status = (value: string) => new Status(value);

/** Opens a raw TCP connection, writes `input`, and returns everything read until `until` matches. */
async function raw(port: number, input: string, until: RegExp): Promise<string> {
  const socket = net.connect({ host: "127.0.0.1", port });
  let text = "";
  socket.setEncoding("latin1");
  socket.write(input);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out; got ${JSON.stringify(text)}`)), 2_000);
    socket.on("data", (chunk: string) => {
      text += chunk;
      if (until.test(text)) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  socket.destroy();
  return text;
}

describe("KvEngine", () => {
  let now = 1_000_000;
  const engine = new KvEngine(() => now);
  after(() => engine.close());

  it("follows Redis's SET options: NX, XX, GET, PX, KEEPTTL", () => {
    assert.deepEqual(engine.execute(["SET", "a", "1", "NX"]), status("OK"));
    assert.equal(engine.execute(["SET", "a", "2", "NX"]), null);
    assert.equal(engine.execute(["SET", "missing", "2", "XX"]), null);
    assert.equal(engine.execute(["SET", "a", "3", "GET"]), "1");
    assert.deepEqual(engine.execute(["SET", "a", "4", "PX", "100"]), status("OK"));
    assert.deepEqual(engine.execute(["SET", "a", "5", "KEEPTTL"]), status("OK"));
    assert.equal(engine.execute(["PTTL", "a"]), 100);
    now += 100;
    assert.equal(engine.execute(["GET", "a"]), null, "expired exactly at its deadline");
    assert.equal(engine.execute(["TTL", "a"]), -2);
    assert.ok(engine.execute(["SET", "a", "1", "NX", "XX"]) instanceof RespError);
    assert.ok(engine.execute(["SET", "a", "1", "PX", "0"]) instanceof RespError);
  });

  it("removes expired keys that nobody reads (active expiry)", async () => {
    const live = new KvEngine();
    for (let i = 0; i < 50; i++) live.execute(["SET", `k${i}`, "v", "PX", "20"]);
    assert.equal(live.keyCount, 50);
    await sleep(350);
    assert.equal(live.keyCount, 0);
    assert.equal(live.stats.expiredKeys, 50);
    live.close();
  });

  it("counts with INCR and refuses to count what isn't a number", () => {
    assert.equal(engine.execute(["INCR", "n"]), 1);
    assert.equal(engine.execute(["INCRBY", "n", "41"]), 42);
    engine.execute(["SET", "word", "abc"]);
    assert.match((engine.execute(["INCR", "word"]) as RespError).message, /not an integer/);
  });

  it("keeps hashes and sets, deleting them when they become empty", () => {
    assert.equal(engine.execute(["HSET", "h", "f1", "a", "f2", "b"]), 2);
    assert.equal(engine.execute(["HSET", "h", "f1", "c"]), 0);
    assert.deepEqual(engine.execute(["HGETALL", "h"]), ["f1", "c", "f2", "b"]);
    assert.deepEqual(engine.execute(["HMGET", "h", "f2", "nope"]), ["b", null]);
    assert.equal(engine.execute(["HDEL", "h", "f1", "f2"]), 2);
    assert.equal(engine.execute(["EXISTS", "h"]), 0);
    assert.equal(engine.execute(["SADD", "s", "x", "y", "x"]), 2);
    assert.equal(engine.execute(["SISMEMBER", "s", "y"]), 1);
    assert.equal(engine.execute(["SREM", "s", "x", "y"]), 2);
    assert.deepEqual(engine.execute(["TYPE", "s"]), status("none"));
  });

  it("refuses commands on the wrong type, and checks arity like Redis", () => {
    engine.execute(["SET", "str", "v"]);
    assert.equal((engine.execute(["HGET", "str", "f"]) as RespError).code, "WRONGTYPE");
    assert.match((engine.execute(["GET"]) as RespError).message, /wrong number of arguments for 'get'/);
    assert.match((engine.execute(["HSET", "h", "f"]) as RespError).message, /wrong number of arguments/);
    assert.match((engine.execute(["NOSUCH"]) as RespError).message, /unknown command/);
  });

  it("matches KEYS patterns", () => {
    engine.execute(["FLUSHALL"]);
    for (const key of ["ncp:reg:1", "ncp:reg:2", "ncp:node:a"]) engine.execute(["SET", key, "1"]);
    assert.deepEqual((engine.execute(["KEYS", "ncp:reg:*"]) as string[]).sort(), ["ncp:reg:1", "ncp:reg:2"]);
    assert.deepEqual(engine.execute(["KEYS", "ncp:node:?"]), ["ncp:node:a"]);
  });
});

describe("respd and RespClient", async () => {
  const server = new RespServer({ port: 0 });
  const port = await server.listen();
  const client = new RespClient(`redis://127.0.0.1:${port}`, { name: "test" });
  await client.connect();
  after(async () => {
    await client.close();
    await server.close();
  });

  it("answers in order when many commands are pipelined in one write", async () => {
    const replies = await Promise.all(Array.from({ length: 1_000 }, () => client.command("INCR", "pipelined")));
    assert.deepEqual(replies, Array.from({ length: 1_000 }, (_, i) => i + 1));
  });

  it("runs MULTI/EXEC blocks atomically, and aborts a block with a bad command", async () => {
    const replies = await client.transaction([["SET", "t", "1"], ["INCR", "t"], ["GET", "t"]]);
    assert.deepEqual(replies, ["OK", 2, "2"]);
    await assert.rejects(client.transaction([["SET", "t", "9"], ["NOSUCH"]]), /unknown command/);
    assert.equal(await client.command("GET", "t"), "2", "nothing in the aborted block ran");
    const [, failure] = await client.transaction([["SET", "word", "abc"], ["INCR", "word"]]);
    assert.ok(failure instanceof RespError, "a runtime error is a value inside EXEC, as in Redis");
  });

  it("rejects error replies from command(), and returns them as values from pipeline()", async () => {
    await client.command("SET", "s", "x");
    await assert.rejects(client.command("HGET", "s", "f"), (error: RespError) => error.code === "WRONGTYPE");
    const [ok, error] = await client.pipeline([["GET", "s"], ["HGET", "s", "f"]]);
    assert.equal(ok, "x");
    assert.ok(error instanceof RespError);
  });

  it("delivers published messages once the subscription is confirmed", async () => {
    const received: [string, string][] = [];
    client.on("message", (channel, message) => received.push([channel, message]));
    await client.subscribe("news", "other");
    assert.equal(await client.command("PUBLISH", "news", "héllo"), 1);
    assert.equal(await client.command("PUBLISH", "nobody", "x"), 0);
    await sleep(50);
    assert.deepEqual(received, [["news", "héllo"]]);
    await client.unsubscribe("news");
    assert.equal(await client.command("PUBLISH", "news", "again"), 0);
  });

  it("speaks inline commands and enforces pub/sub mode, like Redis", async () => {
    assert.equal(await raw(port, "PING\r\n", /\r\n/), "+PONG\r\n");
    const text = await raw(port, "SUBSCRIBE c\r\nGET x\r\n", /-ERR/);
    assert.match(text, /^\*3\r\n\$9\r\nsubscribe\r\n\$1\r\nc\r\n:1\r\n-ERR Can't execute 'get'/);
    assert.match(await raw(port, "*1\r\n$4\r\nPING\r\n*1\r\n$x\r\n", /Protocol error/), /^\+PONG\r\n-ERR Protocol error: bad integer/);
  });

  it("reports itself in INFO and CLIENT LIST", async () => {
    const info = (await client.command("INFO")) as string;
    assert.match(info, /# Stats\r\n/);
    assert.match(info, /connected_clients:\d+/);
    assert.match((await client.command("CLIENT", "LIST")) as string, /name=test /);
  });
});

describe("RespClient across a server restart", () => {
  it("fails fast while down, reconnects with backoff, re-subscribes, and says to resync", async () => {
    let server = new RespServer({ port: 0 });
    const port = await server.listen();
    const client = new RespClient(`redis://127.0.0.1:${port}`);
    await client.connect();
    await client.subscribe("hints");
    await client.command("SET", "soft", "state");
    const messages: string[] = [];
    client.on("message", (_channel, message) => messages.push(message));
    const resynced = new Promise<void>((resolve) => client.once("resync", resolve));

    await server.close();
    await sleep(30);
    await assert.rejects(client.command("PING"), { name: "KvUnavailable" });

    server = new RespServer({ port });
    await server.listen();
    await resynced;
    assert.equal(await client.command("GET", "soft"), null, "a restarted respd has forgotten everything");
    assert.equal(await client.command("PUBLISH", "hints", "back"), 1, "the subscription was restored");
    await sleep(30);
    assert.deepEqual(messages, ["back"]);
    await client.close();
    await server.close();
  });

  it("requires AUTH when the server has a password", async () => {
    const server = new RespServer({ port: 0, password: "s3cret" });
    const port = await server.listen();
    const anonymous = new RespClient(`redis://127.0.0.1:${port}`);
    await anonymous.connect();
    await assert.rejects(anonymous.command("GET", "x"), (error: RespError) => error.code === "NOAUTH");
    const authorised = new RespClient(`redis://:s3cret@127.0.0.1:${port}`);
    await authorised.connect();
    assert.equal(await authorised.command("GET", "x"), null);
    await anonymous.close();
    await authorised.close();
    await server.close();
  });

  it("drops a subscriber that stops reading instead of buffering for it forever", async () => {
    const server = new RespServer({ port: 0, maxSubscriberBacklog: 256 * 1024 });
    const port = await server.listen();
    const stalled = net.connect({ host: "127.0.0.1", port });
    stalled.write("SUBSCRIBE firehose\r\n");
    await sleep(50);
    stalled.pause(); // stop reading: the kernel buffers fill, then respd's queue grows
    const publisher = new RespClient(`redis://127.0.0.1:${port}`);
    await publisher.connect();
    const payload = "x".repeat(16 * 1024);
    for (let i = 0; i < 2_000 && server.stats.slowSubscribersDropped === 0; i++) await publisher.command("PUBLISH", "firehose", payload);
    assert.equal(server.stats.slowSubscribersDropped, 1);
    stalled.destroy();
    await publisher.close();
    await server.close();
  });
});

describe("LocalKv", () => {
  it("behaves like the networked client, without the network", async () => {
    const kv = new LocalKv();
    const received: string[] = [];
    kv.on("message", (_channel, message) => received.push(message));
    await kv.subscribe("c");
    assert.deepEqual(await kv.transaction([["HSET", "h", "f", "v"], ["HGETALL", "h"]]), [1, ["f", "v"]]);
    await assert.rejects(kv.transaction([["NOSUCH"]]), /unknown command/);
    await kv.command("PUBLISH", "c", "one");
    assert.deepEqual(received, [], "delivered asynchronously, as over TCP");
    await sleep(10);
    assert.deepEqual(received, ["one"]);
    kv.engine.close();
  });
});
