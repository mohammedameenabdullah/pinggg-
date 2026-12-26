/**
 * The relay's side of the key-value store: one interface, Kv, with two
 * implementations.
 *
 * RespClient talks RESP2 to respd or Redis over two TCP connections, one for
 * commands and one for pub/sub (a subscribed connection can't run anything
 * else). Each reconnects on its own with jittered exponential backoff.
 * Commands issued in the same tick go out in one write (automatic
 * pipelining): under load, a hundred registry lookups cost one syscall and
 * one round trip instead of a hundred.
 *
 * LocalKv (local.ts) runs the same engine in-process for a single-node relay,
 * so one code path serves both.
 */
import { EventEmitter } from "node:events";
import net from "node:net";
import { encodeCommand, RespError, RespParser, type Arg, type Reply } from "./resp.js";

export type { Arg, Reply };

export interface Kv {
  readonly url: string;
  /** Both connections are up (always true for LocalKv). */
  readonly up: boolean;
  /** Connects, retrying until it works or `timeoutMs` passes. */
  connect(timeoutMs?: number): Promise<void>;
  /** One command. Rejects with RespError on an error reply, KvUnavailable when disconnected. */
  command(...args: Arg[]): Promise<Reply>;
  /** Several commands sent together; error replies come back as RespError values in the array. */
  pipeline(commands: Arg[][]): Promise<Reply[]>;
  /** MULTI … EXEC: the commands run back to back with nothing else in between. Resolves with their replies. */
  transaction(commands: Arg[][]): Promise<Reply[]>;
  /** Resolves once the server has confirmed every subscription. */
  subscribe(...channels: string[]): Promise<void>;
  unsubscribe(...channels: string[]): Promise<void>;
  on(event: "message", listener: (channel: string, message: string) => void): this;
  /**
   * The connections came back after an outage. Messages published meanwhile
   * are gone, and if the server restarted so is everything stored: owners of
   * soft state should write it again.
   */
  on(event: "resync", listener: () => void): this;
  on(event: "down", listener: (reason: string) => void): this;
  close(): Promise<void>;
}

export class KvUnavailable extends Error {
  constructor(message = "the key-value store is unreachable") {
    super(message);
    this.name = "KvUnavailable";
  }
}

interface Pending {
  resolve: (reply: Reply) => void;
  reject: (error: Error) => void;
}

const MIN_BACKOFF_MS = 50;
const MAX_BACKOFF_MS = 2_000;

/** One TCP connection to the server, reconnecting until closed. */
class Connection extends EventEmitter {
  state: "down" | "up" | "closed" = "down";
  private socket: net.Socket | null = null;
  private parser = new RespParser({ encoding: "utf8" });
  private pending: Pending[] = [];
  private outbox: Buffer[] = [];
  private flushQueued = false;
  private attempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly host: string,
    private readonly port: number,
    /** Sent on connect, before anything else: AUTH and CLIENT SETNAME. */
    private readonly preamble: Arg[][],
    /** Pub/sub connections get every reply as an event instead of matching them to commands. */
    private readonly pushMode: boolean,
  ) {
    super();
  }

  start(): void {
    if (this.state === "closed" || this.socket) return;
    const socket = net.connect({ host: this.host, port: this.port });
    this.socket = socket;
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 10_000);
    socket.on("connect", () => {
      this.attempts = 0;
      this.parser = new RespParser({ encoding: "utf8" });
      this.state = "up";
      for (const command of this.preamble) {
        this.send(command).catch((error: Error) => this.emit("preambleError", error));
      }
      this.emit("up");
    });
    socket.on("data", (chunk: Buffer) => this.receive(chunk));
    socket.on("error", () => {}); // "close" follows
    socket.once("close", () => this.lost("connection closed"));
  }

  private receive(chunk: Buffer): void {
    let replies: Reply[];
    try {
      replies = this.parser.push(chunk);
    } catch (error) {
      this.socket?.destroy();
      this.lost(`unparseable reply: ${(error as Error).message}`);
      return;
    }
    for (const reply of replies) {
      if (this.pushMode && Array.isArray(reply)) {
        this.emit("push", reply);
        continue;
      }
      const waiter = this.pending.shift();
      if (waiter) waiter.resolve(reply);
    }
  }

  private lost(reason: string): void {
    if (!this.socket) return;
    this.socket = null;
    const wasUp = this.state === "up";
    if (this.state !== "closed") this.state = "down";
    this.outbox = [];
    const failed = this.pending;
    this.pending = [];
    for (const waiter of failed) waiter.reject(new KvUnavailable(`the key-value store connection was lost (${reason})`));
    if (wasUp) this.emit("down", reason);
    if (this.state === "closed") return;
    // Jittered exponential backoff, so a fleet of relays doesn't reconnect in lockstep.
    const ceiling = Math.min(MAX_BACKOFF_MS, MIN_BACKOFF_MS * 2 ** this.attempts++);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.start();
    }, ceiling / 2 + Math.random() * (ceiling / 2));
    this.reconnectTimer.unref();
  }

  send(args: Arg[]): Promise<Reply> {
    if (this.state !== "up") return Promise.reject(new KvUnavailable());
    return new Promise<Reply>((resolve, reject) => {
      this.outbox.push(encodeCommand(args));
      this.pending.push({ resolve, reject });
      this.scheduleFlush();
    });
  }

  /** Writes a command whose replies arrive as push events (SUBSCRIBE, UNSUBSCRIBE). */
  sendPush(args: Arg[]): boolean {
    if (this.state !== "up") return false;
    this.outbox.push(encodeCommand(args));
    this.scheduleFlush();
    return true;
  }

  private scheduleFlush(): void {
    if (this.flushQueued) return;
    this.flushQueued = true;
    process.nextTick(() => {
      this.flushQueued = false;
      if (this.outbox.length === 0 || !this.socket) return;
      this.socket.write(this.outbox.length === 1 ? this.outbox[0] : Buffer.concat(this.outbox));
      this.outbox = [];
    });
  }

  close(): void {
    this.state = "closed";
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const socket = this.socket;
    if (socket) {
      socket.end();
      setTimeout(() => socket.destroy(), 200).unref();
    }
  }
}

export interface RespClientOptions {
  /** CLIENT SETNAME, so `CLIENT LIST` and logs on the server show which relay is which. */
  name?: string;
  log?: (message: string) => void;
}

export class RespClient extends EventEmitter implements Kv {
  private readonly commands: Connection;
  private readonly subscriber: Connection;
  /** Channels this client wants, whether or not the server has confirmed them yet. */
  private readonly channels = new Set<string>();
  private readonly confirmations = new Map<string, Pending[]>();
  private readonly log: (message: string) => void;
  private connected = false;
  private outage = false;
  private closed = false;

  constructor(
    readonly url: string,
    options: RespClientOptions = {},
  ) {
    super();
    const parsed = new URL(url);
    if (parsed.protocol !== "redis:") throw new Error(`not a redis:// URL: ${url}`);
    const host = parsed.hostname.replace(/^\[|\]$/g, "") || "127.0.0.1";
    const port = Number(parsed.port || 6379);
    const preamble: Arg[][] = [];
    if (parsed.password) preamble.push(parsed.username ? ["AUTH", decodeURIComponent(parsed.username), decodeURIComponent(parsed.password)] : ["AUTH", decodeURIComponent(parsed.password)]);
    this.log = options.log ?? (() => {});
    const name = options.name?.replace(/\s/g, "_");
    this.commands = new Connection(host, port, name ? [...preamble, ["CLIENT", "SETNAME", name]] : preamble, false);
    this.subscriber = new Connection(host, port, name ? [...preamble, ["CLIENT", "SETNAME", `${name}:sub`]] : preamble, true);
    for (const connection of [this.commands, this.subscriber]) {
      connection.on("preambleError", (error: Error) => this.log(`[kv] ${error.message}`));
      connection.on("down", (reason: string) => this.lost(reason));
      connection.on("up", () => this.restored());
    }
    this.subscriber.on("push", (reply: Reply[]) => this.push(reply));
  }

  get up(): boolean {
    return this.commands.state === "up" && this.subscriber.state === "up";
  }

  async connect(timeoutMs = 30_000): Promise<void> {
    this.commands.start();
    this.subscriber.start();
    if (this.up) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off("ready", ready);
        reject(new KvUnavailable(`couldn't reach ${this.url} within ${timeoutMs} ms`));
      }, timeoutMs);
      const ready = () => {
        clearTimeout(timer);
        resolve();
      };
      this.once("ready", ready);
    });
  }

  private lost(reason: string): void {
    if (this.closed) return;
    if (this.connected && !this.outage) {
      this.outage = true;
      this.log(`[kv] lost ${this.url}: ${reason}; reconnecting`);
      this.emit("down", reason);
    }
    for (const waiters of this.confirmations.values()) for (const waiter of waiters) waiter.reject(new KvUnavailable());
    this.confirmations.clear();
  }

  private restored(): void {
    if (!this.up) return;
    // Pub/sub state lives in the connection: a new one starts with no subscriptions.
    const channels = [...this.channels];
    const resubscribed = channels.length ? this.awaitConfirmations(channels, "SUBSCRIBE") : Promise.resolve();
    resubscribed
      .then(() => {
        if (!this.up) return;
        if (!this.connected) {
          this.connected = true;
          this.emit("ready");
        } else if (this.outage) {
          this.outage = false;
          this.log(`[kv] reconnected to ${this.url}`);
          this.emit("resync");
        }
      })
      .catch(() => {}); // dropped again; the next "up" retries
  }

  private push(reply: Reply[]): void {
    const [kind, channel, payload] = reply;
    if (kind === "message" && typeof channel === "string" && typeof payload === "string") {
      this.emit("message", channel, payload);
      return;
    }
    if ((kind === "subscribe" || kind === "unsubscribe") && typeof channel === "string") {
      const waiters = this.confirmations.get(`${kind}:${channel}`);
      waiters?.shift()?.resolve(null);
      if (waiters?.length === 0) this.confirmations.delete(`${kind}:${channel}`);
    }
  }

  /** Sends SUBSCRIBE/UNSUBSCRIBE for these channels and waits for the server to confirm each. */
  private awaitConfirmations(channels: string[], command: "SUBSCRIBE" | "UNSUBSCRIBE"): Promise<void> {
    const kind = command.toLowerCase();
    const confirmed = channels.map(
      (channel) =>
        new Promise<void>((resolve, reject) => {
          const key = `${kind}:${channel}`;
          const waiters = this.confirmations.get(key) ?? [];
          waiters.push({ resolve: () => resolve(), reject });
          this.confirmations.set(key, waiters);
        }),
    );
    // In slices, so a resubscription after an outage isn't one enormous command.
    for (let i = 0; i < channels.length; i += 1_000) {
      if (!this.subscriber.sendPush([command, ...channels.slice(i, i + 1_000)])) {
        return Promise.reject(new KvUnavailable());
      }
    }
    return Promise.all(confirmed).then(() => undefined);
  }

  async command(...args: Arg[]): Promise<Reply> {
    const reply = await this.commands.send(args);
    if (reply instanceof RespError) throw reply;
    return reply;
  }

  pipeline(commands: Arg[][]): Promise<Reply[]> {
    return Promise.all(commands.map((args) => this.commands.send(args)));
  }

  async transaction(commands: Arg[][]): Promise<Reply[]> {
    // Queued in the same tick, so they leave in one write with nothing of anyone else's in between.
    const replies = await this.pipeline([["MULTI"], ...commands, ["EXEC"]]);
    // A command refused while queueing explains the EXECABORT better than EXECABORT does.
    const queued = replies.slice(1, -1).find((reply) => reply instanceof RespError);
    if (queued) throw queued;
    const exec = replies[replies.length - 1];
    if (exec instanceof RespError) throw exec;
    if (!Array.isArray(exec)) throw new RespError("EXECABORT the transaction was aborted");
    return exec;
  }

  async subscribe(...channels: string[]): Promise<void> {
    const fresh = channels.filter((channel) => !this.channels.has(channel));
    for (const channel of fresh) this.channels.add(channel);
    if (fresh.length === 0) return;
    if (!this.up) throw new KvUnavailable();
    await this.awaitConfirmations(fresh, "SUBSCRIBE");
  }

  async unsubscribe(...channels: string[]): Promise<void> {
    const known = channels.filter((channel) => this.channels.delete(channel));
    if (known.length === 0 || !this.up) return;
    await this.awaitConfirmations(known, "UNSUBSCRIBE");
  }

  async close(): Promise<void> {
    this.closed = true;
    this.commands.close();
    this.subscriber.close();
  }
}
