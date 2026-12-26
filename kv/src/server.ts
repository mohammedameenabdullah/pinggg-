/**
 * respd: KvEngine over TCP, speaking RESP2, close enough to Redis that the
 * relay can't tell the difference (KV_URL can point at a real Redis instead).
 *
 * Per connection it adds what the engine doesn't know about: pub/sub mode (a
 * subscribed connection only receives), MULTI/EXEC queueing, optional AUTH,
 * CLIENT names, INFO, and a cap on how far a subscriber may fall behind.
 * Inline commands work too, so `telnet 127.0.0.1 6379` then `PING` answers
 * `+PONG`.
 *
 * There's no persistence: everything the relay keeps here is soft state that
 * its owners re-create after a restart (see server/src/cluster/directory.ts).
 */
import { timingSafeEqual } from "node:crypto";
import net from "node:net";
import { checkCommand, KvEngine, type Subscriber } from "./engine.js";
import { encodeReply, OK, RespError, RespParser, RespProtocolError, Status, type ServerReply } from "./resp.js";

export interface RespServerOptions {
  host?: string;
  /** 0 picks a free port. */
  port?: number;
  /** Share an engine between servers (tests); by default each server has its own. */
  engine?: KvEngine;
  /** Required by AUTH before anything else, like Redis's requirepass. */
  password?: string;
  /**
   * Bytes a subscriber may have queued and unsent before it's disconnected.
   * Redis's default is "client-output-buffer-limit pubsub 32mb": a consumer
   * that stops reading must not make the server hold its messages forever.
   */
  maxSubscriberBacklog?: number;
  log?: (message: string) => void;
}

/** What a subscribed connection may still send (Redis's rule). */
const SUBSCRIBED_COMMANDS = new Set(["SUBSCRIBE", "UNSUBSCRIBE", "PSUBSCRIBE", "PUNSUBSCRIBE", "PING", "QUIT", "RESET"]);

class Client implements Subscriber {
  name = "";
  authenticated: boolean;
  readonly channels = new Set<string>();
  /** Commands queued since MULTI, or null outside a transaction. */
  multi: string[][] | null = null;
  multiFailed = false;
  closing = false;
  readonly connectedAt = Date.now();
  commands = 0;
  private readonly parser = new RespParser({ encoding: "latin1", inline: true });
  private readonly out: string[] = [];
  private corked = false;

  constructor(
    readonly id: number,
    readonly socket: net.Socket,
    private readonly server: RespServer,
  ) {
    this.authenticated = !server.requiresAuth;
    socket.setNoDelay(true);
    socket.on("data", (chunk: Buffer) => this.receive(chunk));
    socket.on("error", () => {}); // "close" follows
    socket.once("close", () => server.dropped(this));
  }

  get address(): string {
    return `${this.socket.remoteAddress}:${this.socket.remotePort}`;
  }

  private receive(chunk: Buffer): void {
    let commands;
    try {
      commands = this.parser.push(chunk);
    } catch (error) {
      if (!(error instanceof RespProtocolError)) throw error;
      return this.protocolError(error);
    }
    for (const command of commands) {
      if (this.closing) break;
      if (!Array.isArray(command) || command.some((word) => typeof word !== "string")) {
        this.send(new RespError("ERR Protocol error: expected an array of bulk strings"));
        this.closing = true;
        break;
      }
      if (command.length === 0) continue; // an empty inline line
      this.commands++;
      this.server.handle(this, command as string[]);
    }
    if (this.parser.failure) return this.protocolError(this.parser.failure);
    this.flush();
    if (this.closing) this.socket.end();
  }

  /** Like Redis: say what was wrong, then close, since the stream can't be followed any more. */
  private protocolError(error: RespProtocolError): void {
    this.send(new RespError(`ERR Protocol error: ${error.message}`));
    this.flush();
    this.socket.end();
  }

  /** Queues a reply; replies to one read are written together. */
  send(reply: ServerReply): void {
    this.out.push(encodeReply(reply));
  }

  private flush(): void {
    if (this.out.length === 0 || this.socket.destroyed) return;
    this.socket.write(this.out.join(""), "latin1");
    this.out.length = 0;
  }

  deliver(channel: string, message: string): void {
    if (this.socket.destroyed) return;
    // Messages published to this subscriber in the same tick leave in one write.
    if (!this.corked) {
      this.corked = true;
      this.socket.cork();
      process.nextTick(() => {
        this.corked = false;
        this.socket.uncork();
      });
    }
    this.socket.write(encodeReply(["message", channel, message]), "latin1");
    if (this.socket.writableLength > this.server.maxSubscriberBacklog) this.server.slowSubscriber(this);
  }
}

export class RespServer {
  readonly engine: KvEngine;
  readonly maxSubscriberBacklog: number;
  readonly startedAt = Date.now();
  readonly stats = { connectionsReceived: 0, slowSubscribersDropped: 0, opsPerSecond: 0 };
  private readonly server: net.Server;
  private readonly clients = new Set<Client>();
  private readonly ownsEngine: boolean;
  private readonly log: (message: string) => void;
  private readonly sampler: NodeJS.Timeout;
  private lastCommandCount = 0;
  private nextId = 1;

  constructor(private readonly options: RespServerOptions = {}) {
    this.engine = options.engine ?? new KvEngine();
    this.ownsEngine = !options.engine;
    this.maxSubscriberBacklog = options.maxSubscriberBacklog ?? 32 * 1024 * 1024;
    this.log = options.log ?? (() => {});
    this.server = net.createServer((socket) => {
      this.stats.connectionsReceived++;
      this.clients.add(new Client(this.nextId++, socket, this));
    });
    this.sampler = setInterval(() => {
      this.stats.opsPerSecond = this.engine.stats.commands - this.lastCommandCount;
      this.lastCommandCount = this.engine.stats.commands;
    }, 1_000);
    this.sampler.unref();
  }

  get requiresAuth(): boolean {
    return Boolean(this.options.password);
  }

  get clientCount(): number {
    return this.clients.size;
  }

  get port(): number {
    return (this.server.address() as net.AddressInfo | null)?.port ?? 0;
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.options.port ?? 6379, this.options.host ?? "127.0.0.1", () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    return this.port;
  }

  /** Stops listening and drops every connection (clients see a reset and reconnect elsewhere or later). */
  async close(): Promise<void> {
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    for (const client of this.clients) client.socket.destroy();
    clearInterval(this.sampler);
    if (this.ownsEngine) this.engine.close();
    await closed;
  }

  dropped(client: Client): void {
    this.clients.delete(client);
    for (const channel of client.channels) this.engine.unsubscribe(client, channel);
  }

  slowSubscriber(client: Client): void {
    this.stats.slowSubscribersDropped++;
    this.log(`[respd] dropped subscriber ${client.address}${client.name ? ` (${client.name})` : ""}: ${client.socket.writableLength} bytes unsent`);
    client.socket.destroy();
  }

  handle(client: Client, args: string[]): void {
    const name = args[0].toUpperCase();
    if (!client.authenticated && name !== "AUTH" && name !== "QUIT") return client.send(new RespError("NOAUTH Authentication required."));
    if (client.channels.size > 0 && !SUBSCRIBED_COMMANDS.has(name)) {
      return client.send(
        new RespError(`ERR Can't execute '${args[0].toLowerCase()}': only (P|S)SUBSCRIBE / (P|S)UNSUBSCRIBE / PING / QUIT / RESET are allowed in this context`),
      );
    }
    if (client.multi && name !== "EXEC" && name !== "DISCARD" && name !== "MULTI" && name !== "QUIT") {
      const invalid = checkCommand(args);
      if (invalid) {
        client.multiFailed = true;
        return client.send(invalid);
      }
      client.multi.push(args);
      return client.send(new Status("QUEUED"));
    }
    switch (name) {
      case "QUIT":
        client.send(OK);
        client.closing = true;
        return;
      case "AUTH":
        return this.auth(client, args);
      case "MULTI":
        if (client.multi) return client.send(new RespError("ERR MULTI calls can not be nested"));
        client.multi = [];
        client.multiFailed = false;
        return client.send(OK);
      case "EXEC": {
        if (!client.multi) return client.send(new RespError("ERR EXEC without MULTI"));
        const queued = client.multi;
        const failed = client.multiFailed;
        client.multi = null;
        if (failed) return client.send(new RespError("EXECABORT Transaction discarded because of previous errors."));
        return client.send(this.engine.executeAll(queued));
      }
      case "DISCARD":
        if (!client.multi) return client.send(new RespError("ERR DISCARD without MULTI"));
        client.multi = null;
        return client.send(OK);
      case "SUBSCRIBE":
        if (args.length < 2) return client.send(new RespError("ERR wrong number of arguments for 'subscribe' command"));
        for (const channel of args.slice(1)) {
          if (!client.channels.has(channel)) {
            client.channels.add(channel);
            this.engine.subscribe(client, channel);
          }
          client.send(["subscribe", channel, client.channels.size]);
        }
        return;
      case "UNSUBSCRIBE": {
        const channels = args.length > 1 ? args.slice(1) : [...client.channels];
        if (channels.length === 0) return client.send(["unsubscribe", null, 0]);
        for (const channel of channels) {
          if (client.channels.delete(channel)) this.engine.unsubscribe(client, channel);
          client.send(["unsubscribe", channel, client.channels.size]);
        }
        return;
      }
      case "PING":
        if (client.channels.size > 0) return client.send(["pong", args[1] ?? ""]);
        return client.send(this.engine.execute(args));
      case "CLIENT":
        return this.clientCommand(client, args);
      case "INFO":
        return client.send(this.info(args[1]));
      default:
        return client.send(this.engine.execute(args));
    }
  }

  private auth(client: Client, args: string[]): void {
    const password = this.options.password;
    if (!password) return client.send(new RespError("ERR AUTH <password> called without any password configured for the default user"));
    const given = args.length === 3 && args[1] === "default" ? args[2] : args.length === 2 ? args[1] : null;
    const a = Buffer.from(given ?? "", "latin1");
    const b = Buffer.from(password, "utf8");
    if (given !== null && a.length === b.length && timingSafeEqual(a, b)) {
      client.authenticated = true;
      return client.send(OK);
    }
    client.send(new RespError("WRONGPASS invalid username-password pair or user is disabled."));
  }

  private clientCommand(client: Client, args: string[]): void {
    switch (args[1]?.toUpperCase()) {
      case "SETNAME":
        if (args.length !== 3 || /\s/.test(args[2])) return client.send(new RespError("ERR Client names cannot contain spaces, newlines or special characters."));
        client.name = args[2];
        return client.send(OK);
      case "GETNAME":
        return client.send(client.name || null);
      case "ID":
        return client.send(client.id);
      case "LIST": {
        const now = Date.now();
        const lines = [...this.clients].map(
          (c) =>
            `id=${c.id} addr=${c.address} name=${c.name} age=${Math.floor((now - c.connectedAt) / 1000)} sub=${c.channels.size} multi=${c.multi ? c.multi.length : -1} omem=${c.socket.writableLength} cmds=${c.commands}`,
        );
        return client.send(lines.join("\n") + "\n");
      }
      default:
        return client.send(new RespError("ERR unknown subcommand or wrong number of arguments for 'client' command"));
    }
  }

  /** INFO, in Redis's format: "# Section" headers and field:value lines. */
  info(section?: string): string {
    const engine = this.engine.stats;
    const sections: Record<string, Record<string, string | number>> = {
      server: {
        redis_version: "7.2.0",
        respd_version: 1,
        process_id: process.pid,
        tcp_port: this.port,
        uptime_in_seconds: Math.floor((Date.now() - this.startedAt) / 1000),
      },
      clients: {
        connected_clients: this.clients.size,
        pubsub_clients: [...this.clients].filter((client) => client.channels.size > 0).length,
      },
      memory: { used_memory: process.memoryUsage().heapUsed },
      stats: {
        total_connections_received: this.stats.connectionsReceived,
        total_commands_processed: engine.commands,
        instantaneous_ops_per_sec: this.stats.opsPerSecond,
        keyspace_hits: engine.keyspaceHits,
        keyspace_misses: engine.keyspaceMisses,
        expired_keys: engine.expiredKeys,
        pubsub_channels: this.engine.channelCount,
        respd_published_messages: engine.published,
        respd_delivered_messages: engine.delivered,
        respd_slow_subscribers_dropped: this.stats.slowSubscribersDropped,
      },
      keyspace: { db0: `keys=${this.engine.keyCount},expires=${this.engine.expiringKeyCount}` },
    };
    const wanted = section?.toLowerCase();
    return Object.entries(sections)
      .filter(([name]) => !wanted || wanted === "all" || wanted === "everything" || wanted === name)
      .map(([name, fields]) => `# ${name[0].toUpperCase()}${name.slice(1)}\r\n${Object.entries(fields).map(([field, value]) => `${field}:${value}\r\n`).join("")}`)
      .join("\r\n");
  }
}
