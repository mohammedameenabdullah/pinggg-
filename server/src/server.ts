/**
 * Puts the pieces together, by role (protocol/SPEC.md §14):
 *
 *   gateway  the HTTP(S) server (bootstrap API, media, web app, WebSocket
 *            upgrades) and the raw TLS listener; sessions, presence, and the
 *            pool of links to routers
 *   router   the message logic (SEND, receipts, groups, keys, lookups) and the
 *            internal link gateways call it over
 *
 * A single relay (`npm start`) is both, with the key-value store in-process,
 * so it runs the same code as a cluster without the network hops. Every node
 * shares PostgreSQL (the inboxes) and the key-value store (who is connected
 * where, and the bus between nodes).
 */
import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import type tls from "node:tls";
import { createPool } from "@network-chat/db";
import { createKv, type Kv } from "@network-chat/kv";
import type pg from "pg";
import { Directory } from "./cluster/directory.js";
import { LinkServer } from "./cluster/link.js";
import { Membership, type NodeInfo } from "./cluster/membership.js";
import { RouterPool } from "./cluster/routing.js";
import type { ServerConfig } from "./config.js";
import { Groups } from "./core/groups.js";
import { Keys } from "./core/keys.js";
import { PresenceService } from "./core/presence.js";
import { ReceiptAggregator } from "./core/receipts.js";
import { SessionRegistry } from "./core/registry.js";
import { Router } from "./core/router.js";
import { RouterService } from "./core/routerService.js";
import { Session, type SessionContext } from "./core/session.js";
import { createApi } from "./http/api.js";
import { WebApp } from "./http/webApp.js";
import type { Mailer } from "./lib/mailer.js";
import { KeyedLimiter } from "./lib/rateLimit.js";
import { MediaService } from "./media/service.js";
import { Store } from "./store.js";
import type { FrameChannel } from "./transport/channel.js";
import { attachWebSocket, listenTcp } from "./transport/listeners.js";
import { acceptProxyProtocol, requestAddress, trustList, type ProxyStats } from "./transport/proxyProtocol.js";

export interface NcpServerOptions {
  config: ServerConfig;
  mailer: Mailer;
  log?: (message: string) => void;
  /** Use this store instead of connecting to config.cluster.kvUrl (tests share one in-process). */
  kv?: Kv;
}

/** Longer than reverse proxies keep an idle connection (typically 60 s), so it's always the proxy that closes one. */
const PROXIED_KEEP_ALIVE_MS = 75_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class NcpServer {
  readonly pool: pg.Pool;
  readonly store: Store;
  readonly kv: Kv;
  readonly membership: Membership;
  readonly directory: Directory;
  readonly registry: SessionRegistry<Session>;
  readonly presence: PresenceService;
  readonly router: Router;
  readonly groups: Groups;
  readonly keys: Keys;
  readonly receipts: ReceiptAggregator;
  readonly routerService: RouterService;
  readonly routerPool: RouterPool;
  readonly linkServer: LinkServer | null;
  readonly media: MediaService;
  readonly web: WebApp;
  readonly isGateway: boolean;
  readonly isRouter: boolean;
  /** TCP connections accepted by the HTTP(S) port: shows keep-alive reusing one connection for many requests. */
  httpConnections = 0;
  /** PROXY protocol headers read (client addresses learned), LOCAL ones (health checks), and bad ones. */
  readonly proxyStats: ProxyStats = { headers: 0, local: 0, rejected: 0 };
  private readonly sessions = new Set<Session>();
  private readonly authLimiter: KeyedLimiter;
  private readonly registrationLimiter: KeyedLimiter;
  private readonly log: (message: string) => void;
  private readonly addressOf = (req: http.IncomingMessage) => requestAddress(req, this.options.config.clientIpHeader);
  private httpServer: http.Server | https.Server | null = null;
  private tcpServer: tls.Server | null = null;
  private maintenanceTimer: NodeJS.Timeout | null = null;
  private stopping = false;
  private draining = false;

  constructor(readonly options: NcpServerOptions) {
    const { config } = options;
    const { cluster } = config;
    this.log = options.log ?? console.log;
    this.isGateway = cluster.roles.includes("gateway");
    this.isRouter = cluster.roles.includes("router");
    this.pool = createPool(config.databaseUrl, { int8: "bigint" });
    this.store = new Store(this.pool);
    const self: NodeInfo = {
      id: `${config.serverId.replace(/[^A-Za-z0-9_.-]/g, "_")}-${randomBytes(3).toString("hex")}`,
      name: config.serverId,
      roles: cluster.roles,
      link: null,
      pid: process.pid,
      startedMs: Date.now(),
      draining: false,
    };
    this.kv = options.kv ?? createKv(cluster.kvUrl, { name: self.id, log: this.log });
    this.membership = new Membership(this.kv, self, { heartbeatMs: cluster.heartbeatMs, ttlMs: cluster.leaseMs }, this.log);
    this.directory = new Directory(this.kv, this.membership, this.isGateway, this.log);

    // Routers' logic. Gateways build it too: the HTTP API uses Keys (device linking) and the bus.
    this.receipts = new ReceiptAggregator(this.store, this.directory, config.limits, this.log);
    this.router = new Router(this.store, this.directory, config.limits, this.receipts);
    this.groups = new Groups(this.store, this.directory, config.limits);
    this.keys = new Keys(this.store, this.directory, config.limits, this.log);
    this.routerService = new RouterService({ store: this.store, router: this.router, groups: this.groups, keys: this.keys, limits: config.limits, log: this.log });
    this.linkServer = this.isRouter && cluster.link ? new LinkServer(this.routerService, self.id, this.log) : null;

    // Gateways' state.
    this.registry = new SessionRegistry<Session>(this.directory, this.log);
    this.presence = new PresenceService(this.store, this.directory, config.limits.presenceGraceMs, this.log);
    this.routerPool = new RouterPool(this.membership, this.isRouter ? this.routerService : null, { callTimeoutMs: cluster.callTimeoutMs }, this.log);
    this.media = new MediaService(this.store, config.limits, config.media, this.addressOf, this.log);
    this.web = new WebApp(config.webDir);
    this.authLimiter = new KeyedLimiter(config.limits.rates.authPerIp);
    this.registrationLimiter = new KeyedLimiter(config.limits.rates.registrationPerIp);
  }

  get connectionCount(): number {
    return this.sessions.size;
  }

  get instanceId(): string {
    return this.membership.self.id;
  }

  async start(): Promise<{ httpPort: number | null; tcpPort: number | null; linkPort: number | null }> {
    const { config, mailer } = this.options;
    await this.kv.connect();
    let linkPort: number | null = null;
    if (this.linkServer && config.cluster.link) {
      const { host, advertise } = config.cluster.link;
      linkPort = await this.linkServer.listen(host, config.cluster.link.port);
      const reachable = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
      this.membership.self.link = advertise ?? `${reachable.includes(":") ? `[${reachable}]` : reachable}:${linkPort}`;
    }
    await this.directory.start();
    this.membership.on("dead", (id: string, how: "expired" | "left") => this.departed(id, how));
    // A janitor took this node for dead and removed its registrations: write them back.
    this.membership.on("presumedDead", () => this.directory.requestResync());
    await this.membership.start();
    this.routerPool.start();
    // A gateway that can't reach any router would only answer "try later": give its links a moment first.
    if (this.isGateway && !this.isRouter && !(await this.routerPool.ready(3_000))) this.log("[routing] no router reachable yet; requests will be refused until one is");

    let httpPort: number | null = null;
    if (this.isGateway) {
      await this.media.init();
      const api = createApi({
        store: this.store,
        keys: this.keys,
        mailer,
        limits: config.limits,
        registrationLimiter: this.registrationLimiter,
        addressOf: this.addressOf,
        media: this.media,
        web: this.web,
        appOrigins: config.appOrigins,
        health: () => ({ draining: this.draining, server: config.serverId, instance: this.instanceId, connections: this.sessions.size }),
        log: this.log,
      });
      const handler = (req: http.IncomingMessage, res: http.ServerResponse) => void api(req, res);
      this.httpServer = config.tls && config.httpOverTls ? https.createServer({ ...config.tls, minVersion: "TLSv1.2" }, handler) : http.createServer(handler);
      // With a listener here, Node no longer answers Expect: 100-continue by itself: the handler decides
      // (the media service checks a chunk's headers before letting its body come).
      this.httpServer.on("checkContinue", handler);
      this.httpServer.on("connection", () => this.httpConnections++);
      attachWebSocket(this.httpServer, { maxFrameBytes: config.limits.maxFrameBytes, onChannel: (channel) => this.accept(channel), addressOf: this.addressOf });
      // A proxy reuses its connections. Node would close one after 5 idle seconds, sometimes just as the next request is sent.
      if (config.clientIpHeader) this.httpServer.keepAliveTimeout = PROXIED_KEEP_ALIVE_MS;
      const trusted = config.proxyProtocol ? trustList(config.proxyProtocol.trusted) : null;
      if (trusted) acceptProxyProtocol(this.httpServer, trusted, this.log, this.proxyStats);
      await new Promise<void>((resolve, reject) => {
        this.httpServer!.once("error", reject);
        this.httpServer!.listen(config.httpPort, config.host, () => resolve());
      });
      httpPort = (this.httpServer.address() as AddressInfo).port;

      if (config.tls) {
        this.tcpServer = await listenTcp({
          host: config.host,
          port: config.tcpPort,
          cert: config.tls.cert,
          key: config.tls.key,
          maxFrameBytes: config.limits.maxFrameBytes,
          onChannel: (channel) => this.accept(channel),
          proxy: trusted ? { trusted, stats: this.proxyStats, log: this.log } : undefined,
        });
      }
    }

    this.maintenanceTimer = setInterval(() => void this.maintain(), config.limits.maintenanceIntervalMs);
    this.maintenanceTimer.unref();
    return { httpPort, tcpPort: this.tcpServer ? (this.tcpServer.address() as AddressInfo).port : null, linkPort };
  }

  private accept(channel: FrameChannel): void {
    if (this.stopping) return channel.destroy();
    const context: SessionContext = {
      limits: this.options.config.limits,
      serverId: this.options.config.serverId,
      store: this.store,
      registry: this.registry,
      forward: (sender, frame) => this.routerPool.forward(sender, frame),
      keys: this.keys,
      media: this.media,
      presence: this.presence,
      authLimiter: this.authLimiter,
      log: this.log,
    };
    const session = new Session(channel, context);
    this.sessions.add(session);
    channel.on("close", () => this.sessions.delete(session));
  }

  /**
   * Another node is gone. If it was a gateway, its registrations would make
   * its accounts look online forever: clean up after it. After a graceful
   * leave, wait out the presence grace period first, since its clients are
   * busy reconnecting elsewhere and shouldn't flicker offline.
   */
  private departed(id: string, how: "expired" | "left"): void {
    const cleanUp = async () => {
      try {
        // Look once more: a lease can lapse on a node that's only slow, or that was just catching up
        // after a store outage. Removing a live gateway's registrations would cut its devices off.
        if (how === "expired" && (await this.membership.hasLease(id))) {
          return this.log(`[cluster] ${id} is alive after all: nothing to clean up`);
        }
        const offline = await this.directory.cleanUpAfter(id, (accountId, version) => this.presence.announceOffline(accountId, version));
        if (offline === null) return; // another node is on it
        // If it's alive after all (it stalled past its lease), it hears this and registers everything again.
        if (how === "expired") await this.membership.announceDead(id);
        if (offline.length) this.log(`[cluster] after ${id}: ${offline.length} account(s) now offline`);
        await this.membership.forget(id);
      } catch (error) {
        this.log(`[cluster] cleaning up after ${id} failed: ${(error as Error).message}`);
      }
    };
    if (how === "expired") void cleanUp();
    else setTimeout(() => void cleanUp(), this.options.config.limits.presenceGraceMs).unref();
  }

  /**
   * Expires old inbox entries, idempotency records, registrations, and idle
   * rate-limit buckets. In a cluster, one node does it per interval: whoever
   * takes the lease in the store first.
   */
  async maintain(): Promise<void> {
    const { acceptedSendRetentionMs, groupReceiptRetentionMs, maintenanceIntervalMs } = this.options.config.limits;
    const lease = (name: string) => this.kv.command("SET", `ncp:lock:${name}`, this.instanceId, "PX", Math.max(1_000, maintenanceIntervalMs - 1_000), "NX").catch(() => null);
    try {
      if ((await lease("maintenance")) === "OK") {
        const removed = await this.store.expire(acceptedSendRetentionMs, groupReceiptRetentionMs);
        if (Object.values(removed).some(Boolean)) this.log(`[maintenance] expired ${JSON.stringify(removed)}`);
      }
      if (this.isGateway && (await lease("media")) === "OK") {
        const media = await this.media.expire();
        if (media) this.log(`[maintenance] expired ${media} media blob(s)`);
      }
    } catch (error) {
      this.log(`[maintenance] failed: ${(error as Error).message}`);
    }
    this.authLimiter.prune();
    this.registrationLimiter.prune();
    this.media.prune();
  }

  /**
   * Graceful shutdown (SPEC.md §8), the same for a deploy as for Ctrl-C:
   *
   * 1. Mark this node draining: routers drop off every gateway's ring, and a
   *    gateway's /v2/health turns 503 so load balancers stop sending it
   *    connections (it keeps serving for drainDelayMs while they notice).
   * 2. A router sends GOAWAY on its links and finishes the calls in flight.
   * 3. A gateway stops accepting and tells each connection to reconnect after
   *    a random delay within the drain window, so the clients arrive at the
   *    other gateways spread out instead of as a thundering herd.
   * 4. Leave the cluster.
   */
  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.draining = true;
    if (this.maintenanceTimer) clearInterval(this.maintenanceTimer);
    await this.membership.setDraining();
    if (this.isGateway && this.options.config.cluster.drainDelayMs > 0) await sleep(this.options.config.cluster.drainDelayMs);
    await this.linkServer?.drain(5_000);

    this.tcpServer?.close();
    this.httpServer?.close();
    this.httpServer?.closeIdleConnections();
    const { drainWindowMs } = this.options.config.limits;
    for (const session of this.sessions) session.drain(Math.floor(Math.random() * drainWindowMs));
    const deadline = Date.now() + 3_000;
    while (this.sessions.size > 0 && Date.now() < deadline) await sleep(20);
    for (const session of this.sessions) session.channel.destroy();
    this.httpServer?.closeAllConnections();
    await sleep(0); // let the last "close" events run
    await this.registry.idle();

    this.routerPool.stop();
    this.presence.stop();
    this.receipts.stop();
    await this.membership.leave();
    await this.linkServer?.close();
    await this.kv.close();
    await this.pool.end();
  }
}
