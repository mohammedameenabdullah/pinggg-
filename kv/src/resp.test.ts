import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { KvEngine } from "./engine.js";
import { encodeCommand, encodeReply, OK, RespError, RespParser, RespProtocolError, Status } from "./resp.js";

describe("RESP2 codec", () => {
  it("reassembles replies split at every possible byte boundary", () => {
    const wire = Buffer.from(encodeReply([OK, 42, "héllo", null, [new RespError("ERR nope"), "x"]]), "latin1");
    for (let cut = 1; cut < wire.length; cut++) {
      const parser = new RespParser({ encoding: "latin1" });
      const replies = [...parser.push(wire.subarray(0, cut)), ...parser.push(wire.subarray(cut))];
      assert.equal(replies.length, 1, `cut at ${cut}`);
      const [status, integer, bulk, nil, nested] = replies[0] as unknown[];
      assert.equal(status, "OK");
      assert.equal(integer, 42);
      assert.equal(bulk, "héllo");
      assert.equal(nil, null);
      assert.ok(Array.isArray(nested) && nested[0] instanceof RespError && nested[0].code === "ERR" && nested[1] === "x");
      assert.equal(parser.buffered, 0);
    }
  });

  it("returns several replies from one read, and keeps the start of the next", () => {
    const parser = new RespParser({ encoding: "utf8" });
    assert.deepEqual(parser.push(Buffer.from("+OK\r\n:1\r\n$3\r\nab")), ["OK", 1]);
    assert.deepEqual(parser.push(Buffer.from("c\r\n")), ["abc"]);
  });

  it("encodes commands as arrays of bulk strings, counting bytes, not characters", () => {
    assert.equal(encodeCommand(["SET", "k", "é"]).toString("latin1"), "*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$2\r\nÃ©\r\n");
  });

  it("is binary-safe on the server: latin1 in, the same bytes out", () => {
    const engine = new KvEngine();
    const parser = new RespParser({ encoding: "latin1" });
    const command = parser.push(encodeCommand(["SET", "k", "日本"]))[0] as string[];
    engine.execute(command);
    const reply = Buffer.from(encodeReply(engine.execute(["GET", "k"])), "latin1");
    assert.deepEqual(new RespParser({ encoding: "utf8" }).push(reply), ["日本"]);
    engine.close();
  });

  it("accepts inline commands on a server, as typed into telnet", () => {
    const parser = new RespParser({ encoding: "latin1", inline: true });
    assert.deepEqual(parser.push(Buffer.from("PING\r\nSET  a   b\n")), [["PING"], ["SET", "a", "b"]]);
  });

  it("rejects malformed streams", () => {
    assert.throws(() => new RespParser({ encoding: "utf8" }).push(Buffer.from("$abc\r\n")), RespProtocolError);
    assert.throws(() => new RespParser({ encoding: "utf8" }).push(Buffer.from("$3\r\nabcd\r\n")), RespProtocolError);
    assert.throws(() => new RespParser({ encoding: "utf8" }).push(Buffer.from("?\r\n")), RespProtocolError);
    assert.throws(() => new RespParser({ encoding: "utf8", maxBulkBytes: 10 }).push(Buffer.from("$11\r\n")), RespProtocolError);
  });

  it("writes statuses and errors on one line", () => {
    assert.equal(encodeReply(new Status("PONG")), "+PONG\r\n");
    assert.equal(encodeReply(new RespError("ERR a\r\nb")), "-ERR a b\r\n");
  });
});
