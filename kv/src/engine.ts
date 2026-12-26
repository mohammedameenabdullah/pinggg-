/**
 * The keyspace and the pub/sub router behind respd and LocalKv: strings,
 * hashes, and sets, with Redis's semantics for the commands the relay uses.
 *
 * Commands run one at a time, each to completion, so every command, and every
 * MULTI/EXEC block, is atomic: nothing else can see it half done. That is the
 * whole concurrency model of Redis as well, and why a single-threaded server
 * can hand out counters and registrations without locks.
 *
 * Keys can expire (SET … PX, PEXPIRE). Like Redis, an expired key is removed
 * lazily, when something touches it, and actively, by sampling keys with a
 * deadline ten times a second, so memory doesn't fill with keys nobody reads.
 */
import { OK, RespError, Status, type ServerReply } from "./resp.js";

type Entry = { kind: "string"; value: string } | { kind: "hash"; value: Map<string, string> } | { kind: "set"; value: Set<string> };

export interface Subscriber {
  /** One published message for a channel this subscriber is on. */
  deliver(channel: string, message: string): void;
}

/**
 * Arity as in Redis's COMMAND table: n means exactly n words (the command's
 * name included), -n means at least n.
 */
export const COMMANDS: Readonly<Record<string, number>> = {
  PING: -1,
  ECHO: 2,
  SELECT: 2,
  COMMAND: -1,
  GET: 2,
  SET: -3,
  MGET: -2,
  DEL: -2,
  EXISTS: -2,
  INCR: 2,
  INCRBY: 3,
  EXPIRE: 3,
  PEXPIRE: 3,
  PERSIST: 2,
  TTL: 2,
  PTTL: 2,
  TYPE: 2,
  KEYS: 2,
  DBSIZE: 1,
  FLUSHALL: -1,
  FLUSHDB: -1,
  HSET: -4,
  HGET: 3,
  HMGET: -3,
  HDEL: -3,
  HGETALL: 2,
  HLEN: 2,
  SADD: -3,
  SREM: -3,
  SMEMBERS: 2,
  SCARD: 2,
  SISMEMBER: 3,
  PUBLISH: 3,
};

/** Null if `args` names a known command with the right number of arguments, else the error Redis would send. */
export function checkCommand(args: readonly string[]): RespError | null {
  const name = args[0]?.toUpperCase() ?? "";
  const arity = COMMANDS[name];
  if (arity === undefined) return new RespError(`ERR unknown command '${args[0] ?? ""}'`);
  if (arity > 0 ? args.length !== arity : args.length < -arity) return new RespError(`ERR wrong number of arguments for '${name.toLowerCase()}' command`);
  if (name === "HSET" && args.length % 2 !== 0) return new RespError("ERR wrong number of arguments for 'hset' command");
  return null;
}

const wrongType = () => new RespError("WRONGTYPE Operation against a key holding the wrong kind of value");
const notInteger = () => new RespError("ERR value is not an integer or out of range");
const syntaxError = () => new RespError("ERR syntax error");

function toInteger(text: string): number {
  if (!/^-?\d{1,16}$/.test(text)) throw notInteger();
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw notInteger();
  return value;
}

/** Redis glob patterns, the subset KEYS needs: * and ?. */
function globToRegExp(pattern: string): RegExp {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${source}$`, "s");
}

export interface EngineStats {
  commands: number;
  expiredKeys: number;
  keyspaceHits: number;
  keyspaceMisses: number;
  published: number;
  /** Messages handed to subscribers (one PUBLISH to n subscribers counts n). */
  delivered: number;
}

export class KvEngine {
  private readonly data = new Map<string, Entry>();
  private readonly expires = new Map<string, number>();
  private readonly channels = new Map<string, Set<Subscriber>>();
  private expiryCursor: Iterator<[string, number]> | null = null;
  private readonly timer: NodeJS.Timeout;
  readonly stats: EngineStats = { commands: 0, expiredKeys: 0, keyspaceHits: 0, keyspaceMisses: 0, published: 0, delivered: 0 };

  constructor(private readonly clock: () => number = Date.now) {
    this.timer = setInterval(() => this.expireSome(), 100);
    this.timer.unref();
  }

  /** Keys, possibly counting a few expired ones not collected yet (as Redis's DBSIZE does). */
  get keyCount(): number {
    return this.data.size;
  }

  get expiringKeyCount(): number {
    return this.expires.size;
  }

  get channelCount(): number {
    return this.channels.size;
  }

  close(): void {
    clearInterval(this.timer);
  }

  // ---- Commands -----------------------------------------------------------------------

  execute(args: readonly string[]): ServerReply {
    const invalid = checkCommand(args);
    if (invalid) return invalid;
    this.stats.commands++;
    try {
      return this.run(args[0].toUpperCase(), args);
    } catch (error) {
      if (error instanceof RespError) return error;
      throw error;
    }
  }

  /** The commands of a MULTI/EXEC block, one after another with nothing in between. */
  executeAll(commands: readonly (readonly string[])[]): ServerReply[] {
    return commands.map((command) => this.execute(command));
  }

  private run(name: string, args: readonly string[]): ServerReply {
    const key = args[1];
    switch (name) {
      case "PING":
        return args.length > 1 ? args[1] : new Status("PONG");
      case "ECHO":
        return args[1];
      case "SELECT":
        return args[1] === "0" ? OK : new RespError("ERR DB index is out of range");
      case "COMMAND":
        return [];

      // Strings
      case "GET":
        return this.string(key)?.value ?? null;
      case "SET":
        return this.set(args);
      case "MGET":
        return args.slice(1).map((name) => {
          const entry = this.lookup(name);
          return entry?.kind === "string" ? entry.value : null;
        });
      case "INCR":
      case "INCRBY": {
        const entry = this.string(key);
        const value = toInteger(entry?.value ?? "0") + (name === "INCR" ? 1 : toInteger(args[2]));
        if (!Number.isSafeInteger(value)) throw notInteger();
        if (entry) entry.value = String(value);
        else this.data.set(key, { kind: "string", value: String(value) });
        return value;
      }

      // Keys
      case "DEL":
        return args.slice(1).reduce((count, name) => (this.lookup(name) ? (this.remove(name), count + 1) : count), 0);
      case "EXISTS":
        return args.slice(1).reduce((count, name) => count + (this.lookup(name) ? 1 : 0), 0);
      case "EXPIRE":
      case "PEXPIRE": {
        const amount = toInteger(args[2]);
        if (!this.lookup(key)) return 0;
        const ms = name === "EXPIRE" ? amount * 1000 : amount;
        if (ms <= 0) this.remove(key);
        else this.expires.set(key, this.clock() + ms);
        return 1;
      }
      case "PERSIST":
        return this.lookup(key) && this.expires.delete(key) ? 1 : 0;
      case "TTL":
      case "PTTL": {
        if (!this.lookup(key)) return -2;
        const at = this.expires.get(key);
        if (at === undefined) return -1;
        const left = at - this.clock();
        return name === "PTTL" ? left : Math.round(left / 1000);
      }
      case "TYPE":
        return new Status(this.lookup(key)?.kind ?? "none");
      case "KEYS": {
        const pattern = globToRegExp(args[1]);
        return [...this.data.keys()].filter((name) => pattern.test(name) && this.lookup(name));
      }
      case "DBSIZE":
        return this.data.size;
      case "FLUSHALL":
      case "FLUSHDB":
        this.data.clear();
        this.expires.clear();
        this.expiryCursor = null;
        return OK;

      // Hashes
      case "HSET": {
        const hash = this.hash(key, true)!;
        let added = 0;
        for (let i = 2; i < args.length; i += 2) {
          if (!hash.has(args[i])) added++;
          hash.set(args[i], args[i + 1]);
        }
        return added;
      }
      case "HGET":
        return this.hash(key)?.get(args[2]) ?? null;
      case "HMGET": {
        const hash = this.hash(key);
        return args.slice(2).map((field) => hash?.get(field) ?? null);
      }
      case "HDEL": {
        const hash = this.hash(key);
        if (!hash) return 0;
        const removed = args.slice(2).reduce((count, field) => count + (hash.delete(field) ? 1 : 0), 0);
        if (hash.size === 0) this.remove(key); // like Redis: an empty hash is no key at all
        return removed;
      }
      case "HGETALL": {
        const out: string[] = [];
        for (const [field, value] of this.hash(key) ?? []) out.push(field, value);
        return out;
      }
      case "HLEN":
        return this.hash(key)?.size ?? 0;

      // Sets
      case "SADD": {
        const set = this.setOf(key, true)!;
        return args.slice(2).reduce((count, member) => (set.has(member) ? count : (set.add(member), count + 1)), 0);
      }
      case "SREM": {
        const set = this.setOf(key);
        if (!set) return 0;
        const removed = args.slice(2).reduce((count, member) => count + (set.delete(member) ? 1 : 0), 0);
        if (set.size === 0) this.remove(key);
        return removed;
      }
      case "SMEMBERS":
        return [...(this.setOf(key) ?? [])];
      case "SCARD":
        return this.setOf(key)?.size ?? 0;
      case "SISMEMBER":
        return this.setOf(key)?.has(args[2]) ? 1 : 0;

      case "PUBLISH":
        return this.publish(args[1], args[2]);
      default:
        return new RespError(`ERR unknown command '${args[0]}'`);
    }
  }

  /** SET key value [NX|XX] [GET] [EX seconds|PX milliseconds|KEEPTTL] */
  private set(args: readonly string[]): ServerReply {
    const [, key, value] = args;
    let condition: "NX" | "XX" | null = null;
    let get = false;
    let ttlMs: number | null = null;
    let keepTtl = false;
    for (let i = 3; i < args.length; i++) {
      const option = args[i].toUpperCase();
      if ((option === "NX" || option === "XX") && !condition) condition = option;
      else if (option === "GET" && !get) get = true;
      else if (option === "KEEPTTL" && ttlMs === null && !keepTtl) keepTtl = true;
      else if ((option === "EX" || option === "PX") && ttlMs === null && !keepTtl && i + 1 < args.length) {
        const amount = toInteger(args[++i]);
        if (amount <= 0) throw new RespError("ERR invalid expire time in 'set' command");
        ttlMs = option === "EX" ? amount * 1000 : amount;
      } else throw syntaxError();
    }
    const existing = this.lookup(key);
    if (get && existing && existing.kind !== "string") throw wrongType();
    const previous = existing?.kind === "string" ? existing.value : null;
    const allowed = condition === null || (condition === "NX" ? !existing : Boolean(existing));
    if (allowed) {
      this.data.set(key, { kind: "string", value });
      if (ttlMs !== null) this.expires.set(key, this.clock() + ttlMs);
      else if (!keepTtl) this.expires.delete(key);
    }
    if (get) return previous;
    return allowed ? OK : null;
  }

  // ---- Lookups ------------------------------------------------------------------------

  /** The live entry for a key, removing it first if its deadline has passed. */
  private lookup(key: string): Entry | undefined {
    const at = this.expires.get(key);
    if (at !== undefined && at <= this.clock()) {
      this.remove(key);
      this.stats.expiredKeys++;
    }
    const entry = this.data.get(key);
    if (entry) this.stats.keyspaceHits++;
    else this.stats.keyspaceMisses++;
    return entry;
  }

  private string(key: string): { kind: "string"; value: string } | undefined {
    const entry = this.lookup(key);
    if (entry && entry.kind !== "string") throw wrongType();
    return entry;
  }

  private hash(key: string, create = false): Map<string, string> | undefined {
    const entry = this.lookup(key);
    if (entry) {
      if (entry.kind !== "hash") throw wrongType();
      return entry.value;
    }
    if (!create) return undefined;
    const value = new Map<string, string>();
    this.data.set(key, { kind: "hash", value });
    return value;
  }

  private setOf(key: string, create = false): Set<string> | undefined {
    const entry = this.lookup(key);
    if (entry) {
      if (entry.kind !== "set") throw wrongType();
      return entry.value;
    }
    if (!create) return undefined;
    const value = new Set<string>();
    this.data.set(key, { kind: "set", value });
    return value;
  }

  private remove(key: string): void {
    this.data.delete(key);
    this.expires.delete(key);
  }

  /** Active expiry: look at up to 200 keys with a deadline, resuming where the last round stopped. */
  private expireSome(): void {
    const now = this.clock();
    let wrapped = false;
    for (let checked = 0; checked < 200 && this.expires.size > 0; checked++) {
      this.expiryCursor ??= this.expires.entries();
      const step = this.expiryCursor.next();
      if (step.done) {
        this.expiryCursor = null;
        if (wrapped) break;
        wrapped = true;
        continue;
      }
      const [key, at] = step.value;
      if (at <= now) {
        this.remove(key);
        this.stats.expiredKeys++;
      }
    }
  }

  // ---- Pub/sub --------------------------------------------------------------------------

  subscribe(subscriber: Subscriber, channel: string): void {
    const subscribers = this.channels.get(channel) ?? new Set<Subscriber>();
    subscribers.add(subscriber);
    this.channels.set(channel, subscribers);
  }

  unsubscribe(subscriber: Subscriber, channel: string): void {
    const subscribers = this.channels.get(channel);
    if (!subscribers) return;
    subscribers.delete(subscriber);
    if (subscribers.size === 0) this.channels.delete(channel);
  }

  /**
   * Hands the message to everyone subscribed right now and forgets it:
   * at-most-once delivery. A subscriber that isn't connected at this moment
   * never sees it, which is why the relay treats these messages as hints and
   * keeps the truth in PostgreSQL (protocol/SPEC.md §5.3).
   */
  publish(channel: string, message: string): number {
    this.stats.published++;
    const subscribers = this.channels.get(channel);
    if (!subscribers) return 0;
    const receivers = [...subscribers];
    for (const subscriber of receivers) subscriber.deliver(channel, message);
    this.stats.delivered += receivers.length;
    return receivers.length;
  }
}
