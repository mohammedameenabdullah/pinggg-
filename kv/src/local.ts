/**
 * The Kv interface without a network: the same KvEngine respd runs, called
 * in-process. A single relay (`npm start`) uses this, so it runs the exact
 * registry and pub/sub code a cluster does, just without the hops. Replies and
 * messages still arrive asynchronously, as they would over TCP, so nothing
 * comes to depend on them being instant.
 */
import { EventEmitter } from "node:events";
import type { Kv } from "./client.js";
import { checkCommand, KvEngine, type Subscriber } from "./engine.js";
import { RespError, Status, type Arg, type Reply, type ServerReply } from "./resp.js";

function toReply(reply: ServerReply): Reply {
  if (reply instanceof Status) return reply.value;
  if (Array.isArray(reply)) return reply.map(toReply);
  return reply;
}

const words = (args: Arg[]) => args.map(String);

export class LocalKv extends EventEmitter implements Kv {
  readonly url = "memory:";
  readonly up = true;
  private readonly channels = new Set<string>();
  private queue: [string, string][] = [];
  private readonly subscriber: Subscriber = {
    deliver: (channel, message) => {
      this.queue.push([channel, message]);
      if (this.queue.length === 1) setImmediate(() => this.drain());
    },
  };

  constructor(readonly engine: KvEngine = new KvEngine()) {
    super();
  }

  async connect(): Promise<void> {}

  async command(...args: Arg[]): Promise<Reply> {
    const reply = toReply(this.engine.execute(words(args)));
    if (reply instanceof RespError) throw reply;
    return reply;
  }

  async pipeline(commands: Arg[][]): Promise<Reply[]> {
    return commands.map((args) => toReply(this.engine.execute(words(args))));
  }

  async transaction(commands: Arg[][]): Promise<Reply[]> {
    const invalid = commands.map((args) => checkCommand(words(args))).find(Boolean);
    if (invalid) throw invalid;
    return this.engine.executeAll(commands.map(words)).map(toReply);
  }

  async subscribe(...channels: string[]): Promise<void> {
    for (const channel of channels) {
      if (this.channels.has(channel)) continue;
      this.channels.add(channel);
      this.engine.subscribe(this.subscriber, channel);
    }
  }

  async unsubscribe(...channels: string[]): Promise<void> {
    for (const channel of channels) {
      if (!this.channels.delete(channel)) continue;
      this.engine.unsubscribe(this.subscriber, channel);
    }
  }

  private drain(): void {
    const batch = this.queue;
    this.queue = [];
    for (const [channel, message] of batch) {
      if (this.channels.has(channel)) this.emit("message", channel, message);
    }
  }

  async close(): Promise<void> {
    for (const channel of this.channels) this.engine.unsubscribe(this.subscriber, channel);
    this.channels.clear();
  }
}
