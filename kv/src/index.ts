/**
 * @network-chat/kv: respd (a Redis-compatible key-value store and pub/sub bus)
 * and the client the relay uses to reach it, or a real Redis.
 */
import { RespClient, type Kv, type RespClientOptions } from "./client.js";
import { LocalKv } from "./local.js";

export { KvUnavailable, RespClient, type Kv, type RespClientOptions } from "./client.js";
export { checkCommand, COMMANDS, KvEngine, type EngineStats, type Subscriber } from "./engine.js";
export { LocalKv } from "./local.js";
export { encodeCommand, encodeReply, OK, RespError, RespParser, RespProtocolError, Status, type Arg, type Reply, type ServerReply } from "./resp.js";
export { RespServer, type RespServerOptions } from "./server.js";

/** "memory:" (or nothing) runs the store in-process; "redis://[:password@]host:port" connects to respd or Redis. */
export function createKv(url: string | undefined, options: RespClientOptions = {}): Kv {
  if (!url || url === "memory:") return new LocalKv();
  if (url.startsWith("redis://")) return new RespClient(url, options);
  throw new Error(`KV_URL must be "memory:" or redis://host:port, not ${url}`);
}
