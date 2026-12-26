/**
 * An L4 (TCP) load balancer for the relay's gateways: the role HAProxy plays
 * in production (protocol/SPEC.md §14.5). It never looks inside the bytes: TLS
 * is end to end between the client and a gateway, so this works the same for
 * raw NCP over TLS, HTTPS, and WebSocket.
 *
 * Per client connection: pick a gateway, open a TCP connection to it, send a
 * PROXY v2 header with the client's address, then copy bytes both ways until
 * either side closes (a half-close is passed on, as a FIN).
 *
 * The concepts it demonstrates:
 *
 * - Least connections, not round robin. A chat connection lasts hours, so
 *   "requests" are the wrong unit: each new connection goes to the gateway
 *   holding the fewest.
 * - Slow start. A gateway that just came up has no connections, so least
 *   connections alone would hand it the whole reconnect herd at once; its
 *   share ramps up over `slowStartMs` instead.
 * - Active health checks: GET /v2/health every interval, `rise` successes to
 *   go up, `fall` failures to go down. A draining gateway answers 503 and gets
 *   no new connections while keeping the ones it has.
 * - Passive checks and redispatch: a refused connect marks the gateway down
 *   at once and the client is retried on another, so a crash costs clients
 *   nothing beyond their own dropped connection.
 */
import { EventEmitter } from "node:events";
import net from "node:net";
import tls from "node:tls";
import { proxyLocal, proxyV2 } from "./proxyHeader.js";

export interface FrontendConfig {
  name: string;
  host: string;
  port: number;
  /** Which of a backend's ports this frontend forwards to (e.g. "tcp" or "http"). */
  target: string;
}

export interface BackendConfig {
  name: string;
  host: string;
  /** Ports by role, e.g. { tcp: 7101, http: 8101 }. */
  ports: Record<string, number>;
}

export interface CheckConfig {
  /** Which backend port to check, and the HTTP path. */
  port: string;
  path: string;
  intervalMs: number;
  timeoutMs: number;
  rise: number;
  fall: number;
  /** Check over TLS (HAProxy's check-ssl verify none): the gateways serve HTTPS when they have a certificate. */
  tls?: boolean;
}

export interface BalancerOptions {
  frontends: FrontendConfig[];
  backends?: BackendConfig[];
  check: CheckConfig;
  /** Send a PROXY v2 header to backends (and LOCAL on health checks). */
  sendProxy: boolean;
  connectTimeoutMs: number;
  /** Other backends to try when a connect fails. */
  retries: number;
  slowStartMs: number;
  /** Close a connection that carries nothing either way for this long. The relay's heartbeats keep live ones busy. */
  idleTimeoutMs: number;
  log?: (message: string) => void;
}

export const DEFAULT_OPTIONS: Omit<BalancerOptions, "frontends"> = {
  check: { port: "http", path: "/v2/health", intervalMs: 1_000, timeoutMs: 1_000, rise: 2, fall: 2 },
  sendProxy: true,
  connectTimeoutMs: 2_000,
  retries: 2,
  slowStartMs: 5_000,
  idleTimeoutMs: 10 * 60_000,
};

/** up: takes connections. drain: health says draining, or an operator said so. down: failing checks. maint: an operator took it out. */
export type BackendState = "up" | "drain" | "down" | "maint";

export class Backend {
  state: BackendState = "down";
  /** Set by an operator: "drain" or "maint" override what health checks say. */
  admin: "ready" | "drain" | "maint" = "ready";
  active = 0;
  total = 0;
  failedConnects = 0;
  bytesIn = 0;
  bytesOut = 0;
  upSince = 0;
  /** Configured at start: its first time up skips slow start, as HAProxy's does (a cold start would otherwise crawl). */
  coldStart = false;
  readonly perFrontend = new Map<string, number>();
  readonly check = { ok: 0, fail: 0, last: "never" as string, latencyMs: 0, at: 0, changes: 0 };
  /** Sockets to this backend, for live byte counts. */
  readonly sockets = new Set<net.Socket>();
  timer: NodeJS.Timeout | null = null;

  constructor(readonly config: BackendConfig) {}

  get name(): string {
    return this.config.name;
  }

  /** 0.1 → 1 over the slow-start period after coming up. */
  weight(now: number, slowStartMs: number): number {
    if (slowStartMs <= 0) return 1;
    return Math.min(1, Math.max(0.1, (now - this.upSince) / slowStartMs));
  }

  takesConnections(): boolean {
    return this.state === "up" && this.admin === "ready";
  }
}

export class Frontend {
  active = 0;
  total = 0;
  /** Clients turned away because no backend could take them. */
  rejected = 0;
  server: net.Server | null = null;
  constructor(readonly config: FrontendConfig) {}
}

export class L4Balancer extends EventEmitter {
  readonly options: BalancerOptions;
  readonly frontends: Frontend[];
  readonly backends = new Map<string, Backend>();
  readonly startedAt = Date.now();
  private rotation = 0;
  private stopped = false;
  private readonly log: (message: string) => void;

  constructor(options: Partial<BalancerOptions> & Pick<BalancerOptions, "frontends">) {
    super();
    this.options = { ...DEFAULT_OPTIONS, ...options, check: { ...DEFAULT_OPTIONS.check, ...options.check } };
    this.log = options.log ?? console.log;
    this.frontends = this.options.frontends.map((config) => new Frontend(config));
    for (const backend of options.backends ?? []) this.addBackend(backend).coldStart = true;
  }

  async start(): Promise<Record<string, number>> {
    const ports: Record<string, number> = {};
    for (const frontend of this.frontends) {
      // allowHalfOpen: a client's FIN is passed to the gateway as a FIN, not turned into a full close.
      const server = net.createServer({ allowHalfOpen: true, noDelay: true }, (client) => this.accept(frontend, client));
      frontend.server = server;
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(frontend.config.port, frontend.config.host, () => {
          server.off("error", reject);
          resolve();
        });
      });
      ports[frontend.config.name] = (server.address() as net.AddressInfo).port;
    }
    return ports;
  }

  // ---- Backends ---------------------------------------------------------------------------

  addBackend(config: BackendConfig): Backend {
    const existing = this.backends.get(config.name);
    if (existing) {
      // Same name, new address (a restarted gateway on a new port): keep the counters.
      Object.assign(existing.config, config);
      return existing;
    }
    const backend = new Backend({ ...config, ports: { ...config.ports } });
    this.backends.set(config.name, backend);
    this.log(`[lb] backend ${config.name} added (${config.host} ${JSON.stringify(config.ports)})`);
    this.scheduleCheck(backend, 0);
    return backend;
  }

  /** Stops sending new connections to it; connections it has carry on until they close. */
  removeBackend(name: string): boolean {
    const backend = this.backends.get(name);
    if (!backend) return false;
    if (backend.timer) clearTimeout(backend.timer);
    this.backends.delete(name);
    this.log(`[lb] backend ${name} removed (${backend.active} connection(s) carry on)`);
    return true;
  }

  setAdminState(name: string, admin: Backend["admin"]): boolean {
    const backend = this.backends.get(name);
    if (!backend) return false;
    backend.admin = admin;
    this.log(`[lb] backend ${name}: operator set ${admin}`);
    if (admin === "ready") this.scheduleCheck(backend, 0);
    return true;
  }

  private setState(backend: Backend, state: BackendState, why: string): void {
    if (backend.state === state) return;
    const before = backend.state;
    backend.state = state;
    backend.check.changes++;
    if (state === "up") backend.upSince = backend.coldStart && backend.check.changes === 1 ? 0 : Date.now();
    this.log(`[lb] backend ${backend.name}: ${before} → ${state} (${why})`);
    this.emit("state", backend, before);
  }

  // ---- Health checks ----------------------------------------------------------------------

  private scheduleCheck(backend: Backend, delayMs: number): void {
    if (backend.timer) clearTimeout(backend.timer);
    if (this.stopped) return;
    backend.timer = setTimeout(() => void this.runCheck(backend), delayMs);
    backend.timer.unref();
  }

  private async runCheck(backend: Backend): Promise<void> {
    if (this.stopped || !this.backends.has(backend.name)) return;
    if (backend.admin === "maint") return; // no checks in maintenance; "ready" restarts them
    const started = Date.now();
    const result = await this.probe(backend);
    const { check } = backend;
    check.latencyMs = Date.now() - started;
    check.at = Date.now();
    check.last = result.detail;
    const { rise, fall } = this.options.check;
    if (result.outcome === "ok") {
      check.ok++;
      check.fail = 0;
      // The first success after starting brings a backend up at once; after a failure it takes `rise`.
      if (backend.state !== "up" && (check.ok >= rise || backend.check.changes === 0)) this.setState(backend, "up", result.detail);
    } else if (result.outcome === "draining") {
      check.ok = 0;
      this.setState(backend, "drain", "it says it's draining");
    } else {
      check.ok = 0;
      check.fail++;
      if (backend.state !== "down" && check.fail >= fall) this.setState(backend, "down", `${check.fail} failed checks: ${result.detail}`);
    }
    this.scheduleCheck(backend, this.options.check.intervalMs);
  }

  /** One HTTP/1.1 health check over a raw TCP connection (with a PROXY LOCAL header first). */
  private probe(backend: Backend): Promise<{ outcome: "ok" | "draining" | "fail"; detail: string }> {
    const { port, path, timeoutMs } = this.options.check;
    return new Promise((resolve) => {
      const raw = net.connect({ host: backend.config.host, port: backend.config.ports[port] });
      let socket: net.Socket = raw;
      let response = "";
      let settled = false;
      const done = (outcome: "ok" | "draining" | "fail", detail: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        raw.destroy();
        resolve({ outcome, detail });
      };
      const timer = setTimeout(() => done("fail", `no answer in ${timeoutMs} ms`), timeoutMs);
      const request = `GET ${path} HTTP/1.1\r\nHost: ${backend.config.host}\r\nUser-Agent: ncp-lb\r\nConnection: close\r\n\r\n`;
      raw.on("connect", () => {
        // The PROXY header comes first, in the clear, before any TLS.
        if (this.options.sendProxy) raw.write(proxyLocal());
        if (!this.options.check.tls) return void raw.write(request);
        socket = tls.connect({ socket: raw, servername: "localhost", rejectUnauthorized: false }, () => socket.write(request));
        listen(socket);
      });
      raw.on("error", (error: NodeJS.ErrnoException) => done("fail", error.code ?? error.message));
      if (!this.options.check.tls) listen(raw);
      function listen(socket: net.Socket) {
        socket.on("data", (chunk) => {
          response += chunk.toString("latin1");
          if (response.length > 16_384) done("fail", "response too long");
        });
        socket.on("end", () => {
          const status = Number(response.match(/^HTTP\/1\.[01] (\d{3})/)?.[1] ?? 0);
          if (status >= 200 && status < 400) return done("ok", `HTTP ${status}`);
          if (status === 503 && /"draining"\s*:\s*true/.test(response)) return done("draining", "HTTP 503 draining");
          done("fail", status ? `HTTP ${status}` : "no HTTP response");
        });
        socket.on("error", (error: NodeJS.ErrnoException) => done("fail", error.code ?? error.message));
      }
    });
  }

  // ---- Choosing a backend -----------------------------------------------------------------

  /** Least connections, scaled by slow-start weight; ties go round robin. */
  pick(excluded: ReadonlySet<string> = new Set()): Backend | null {
    const now = Date.now();
    let best: Backend | null = null;
    let bestScore = Infinity;
    const candidates = [...this.backends.values()].filter((backend) => backend.takesConnections() && !excluded.has(backend.name));
    if (candidates.length === 0) return null;
    const offset = this.rotation++ % candidates.length;
    for (let i = 0; i < candidates.length; i++) {
      const backend = candidates[(offset + i) % candidates.length];
      const score = (backend.active + 1) / backend.weight(now, this.options.slowStartMs);
      if (score < bestScore) {
        best = backend;
        bestScore = score;
      }
    }
    return best;
  }

  // ---- Relaying ---------------------------------------------------------------------------

  private accept(frontend: Frontend, client: net.Socket): void {
    if (this.stopped) return void client.destroy();
    frontend.active++;
    frontend.total++;
    client.pause(); // hold the client's first bytes until a backend is connected
    client.on("error", () => {});
    const source = { address: client.remoteAddress ?? "0.0.0.0", port: client.remotePort ?? 0 };
    const destination = { address: client.localAddress ?? "0.0.0.0", port: client.localPort ?? 0 };
    let finished = false;
    client.once("close", () => {
      if (!finished) frontend.active--;
      finished = true;
    });

    const tried = new Set<string>();
    const attempt = () => {
      if (client.destroyed) return;
      const backend = tried.size <= this.options.retries ? this.pick(tried) : null;
      if (!backend) {
        frontend.rejected++;
        this.log(`[lb] ${frontend.config.name}: no backend for ${source.address}:${source.port}`);
        return void client.destroy();
      }
      tried.add(backend.name);
      const port = backend.config.ports[frontend.config.target];
      const upstream = net.connect({ host: backend.config.host, port, allowHalfOpen: true, noDelay: true });
      backend.active++;
      backend.perFrontend.set(frontend.config.name, (backend.perFrontend.get(frontend.config.name) ?? 0) + 1);
      backend.sockets.add(upstream);
      let connected = false;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        backend.active--;
        backend.perFrontend.set(frontend.config.name, (backend.perFrontend.get(frontend.config.name) ?? 1) - 1);
        backend.sockets.delete(upstream);
        backend.bytesOut += upstream.bytesWritten;
        backend.bytesIn += upstream.bytesRead;
      };
      const timer = setTimeout(() => upstream.destroy(new Error("connect timeout")), this.options.connectTimeoutMs);
      upstream.once("connect", () => {
        clearTimeout(timer);
        connected = true;
        backend.total++;
        if (this.options.sendProxy) upstream.write(proxyV2(source, destination));
        client.pipe(upstream);
        upstream.pipe(client);
        client.resume();
        const idle = () => {
          client.destroy();
          upstream.destroy();
        };
        client.setTimeout(this.options.idleTimeoutMs, idle);
        upstream.setTimeout(this.options.idleTimeoutMs, idle);
      });
      upstream.on("error", (error: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        if (connected) return void client.destroy(); // mid-stream: the client reconnects on its own
        // Never connected: passive health check, then redispatch to another backend.
        backend.failedConnects++;
        backend.check.fail = this.options.check.fall;
        backend.check.ok = 0;
        if (backend.state === "up") this.setState(backend, "down", `connect failed: ${error.code ?? error.message}`);
        release();
        attempt();
      });
      upstream.once("close", () => {
        release();
        if (connected) client.destroy();
      });
      client.once("close", () => {
        if (connected) upstream.destroy();
      });
    };
    attempt();
  }

  // ---- Reporting --------------------------------------------------------------------------

  stats() {
    const now = Date.now();
    return {
      uptimeMs: now - this.startedAt,
      frontends: this.frontends.map((frontend) => ({
        name: frontend.config.name,
        listen: `${frontend.config.host}:${(frontend.server?.address() as net.AddressInfo | null)?.port ?? frontend.config.port}`,
        target: frontend.config.target,
        active: frontend.active,
        total: frontend.total,
        rejected: frontend.rejected,
      })),
      backends: [...this.backends.values()].map((backend) => {
        let liveIn = 0;
        let liveOut = 0;
        for (const socket of backend.sockets) {
          liveIn += socket.bytesRead;
          liveOut += socket.bytesWritten;
        }
        return {
          name: backend.name,
          address: `${backend.config.host} ${Object.entries(backend.config.ports).map(([role, port]) => `${role}:${port}`).join(" ")}`,
          state: backend.admin === "ready" ? backend.state : `${backend.admin} (${backend.state})`,
          active: backend.active,
          perFrontend: Object.fromEntries(backend.perFrontend),
          total: backend.total,
          failedConnects: backend.failedConnects,
          weight: backend.state === "up" ? Number(backend.weight(now, this.options.slowStartMs).toFixed(2)) : 0,
          bytesIn: backend.bytesIn + liveIn,
          bytesOut: backend.bytesOut + liveOut,
          check: { last: backend.check.last, latencyMs: backend.check.latencyMs, agoMs: backend.check.at ? now - backend.check.at : null },
        };
      }),
    };
  }

  /** Stops accepting; relayed connections get `graceMs` to finish on their own, then are closed. */
  async stop(graceMs = 0): Promise<void> {
    this.stopped = true;
    for (const backend of this.backends.values()) if (backend.timer) clearTimeout(backend.timer);
    const closed = Promise.all(this.frontends.map((frontend) => new Promise<void>((resolve) => (frontend.server ? frontend.server.close(() => resolve()) : resolve()))));
    if (graceMs > 0) await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, graceMs))]);
    this.destroyConnections();
    await closed;
  }

  /** Closes every relayed connection too (stop() leaves them to finish). */
  destroyConnections(): void {
    for (const backend of this.backends.values()) for (const socket of backend.sockets) socket.destroy();
  }
}
