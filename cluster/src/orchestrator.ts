/**
 * `npm run cluster`: the relay as a cluster on one machine, each node its own
 * process.
 *
 *   clients ──► ncp-lb :7443 (raw TLS) :8080 (HTTPS) ──PROXY v2──► gateways gw1..gwN
 *                                                               │ internal link (TCP)
 *                                                               ▼
 *                                      routers r1..rM ◄─────────┘
 *               every node ──► respd :6380 (registry, pub/sub)   every node ──► PostgreSQL
 *
 * Production would run HAProxy and Redis on separate machines; ncp-lb and
 * respd speak the same protocols, so swapping them is configuration.
 *
 * A control API on 127.0.0.1:7000 (no authentication: loopback only) lets the
 * load generator, or you with curl, break things on purpose:
 *
 *   GET  /status                 every node, its state, ports, and the balancer's view
 *   POST /nodes/gw1/kill         crash (no draining): clients see the TCP connection die
 *   POST /nodes/gw1/drain        graceful stop, as for a deploy
 *   POST /nodes/gw1/start        start a stopped node again, on the same ports
 *   POST /nodes/gw1/restart      drain, then start: one step of a rolling deploy
 *   POST /deploy                 rolling restart of every gateway and router, one at a time
 *   POST /shutdown               stop everything gracefully (as Ctrl-C does)
 *
 * Environment: GATEWAYS (3), ROUTERS (2), KV_PORT (6380), LB_TCP_PORT (7443),
 * LB_HTTP_PORT (8080), LB_STATS_PORT (8404), CONTROL_PORT (7000), LB_HOST
 * (0.0.0.0), and DATABASE_URL as for the relay.
 */
import { fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { databaseUrl, describeDatabase } from "@network-chat/db";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const env = process.env;
const GATEWAYS = Number(env.GATEWAYS ?? 3);
const ROUTERS = Number(env.ROUTERS ?? 2);
const KV_PORT = Number(env.KV_PORT ?? 6380);
const LB_HOST = env.LB_HOST ?? "0.0.0.0";
const LB_TCP_PORT = Number(env.LB_TCP_PORT ?? 7443);
const LB_HTTP_PORT = Number(env.LB_HTTP_PORT ?? 8080);
const LB_STATS_PORT = Number(env.LB_STATS_PORT ?? 8404);
const CONTROL_PORT = Number(env.CONTROL_PORT ?? 7000);
const haveTls = existsSync(path.join(ROOT, env.TLS_CERT ?? "data/dev-cert.pem"));

type Kind = "kv" | "router" | "gateway" | "balancer";
type State = "starting" | "up" | "draining" | "stopped" | "crashed";

const COLORS: Record<Kind, string> = { kv: "35", router: "36", gateway: "32", balancer: "33" };

class Node {
  child: ChildProcess | null = null;
  state: State = "stopped";
  info: Record<string, unknown> = {};
  startedAt = 0;
  starts = 0;
  private exited: Promise<void> = Promise.resolve();

  constructor(
    readonly name: string,
    readonly kind: Kind,
    readonly script: string,
    readonly env: Record<string, string>,
    readonly ports: Record<string, number>,
  ) {}

  /** Starts the process and resolves once it reports ready. */
  async start(): Promise<void> {
    if (this.child) return;
    this.state = "starting";
    this.starts++;
    const child = fork(path.join(ROOT, this.script), [], {
      cwd: ROOT,
      execArgv: ["--import", "tsx"],
      env: { ...process.env, ...this.env },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    this.child = child;
    const prefix = `\x1b[${COLORS[this.kind]}m${this.name.padEnd(4)}\x1b[0m │ `;
    for (const stream of [child.stdout!, child.stderr!]) {
      let partial = "";
      stream.on("data", (chunk: Buffer) => {
        const lines = (partial + chunk.toString()).split("\n");
        partial = lines.pop()!;
        for (const line of lines) if (line.trim()) process.stdout.write(prefix + line.replace(/\r$/, "") + "\n");
      });
    }
    this.exited = new Promise((resolve) =>
      child.once("exit", (code, signal) => {
        if (this.child === child) this.child = null;
        if (this.state !== "crashed") this.state = "stopped";
        log(`${this.name} exited (${signal ?? `code ${code}`})`);
        resolve();
      }),
    );
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${this.name} didn't report ready within 60 s`)), 60_000);
      child.on("message", (message: { ready?: boolean }) => {
        if (!message?.ready) return;
        clearTimeout(timer);
        this.info = message as Record<string, unknown>;
        this.state = "up";
        this.startedAt = Date.now();
        resolve();
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`${this.name} exited with code ${code} while starting`));
      });
    });
  }

  /** Graceful: the node drains (BYE to clients, GOAWAY to gateways) and exits. */
  async drain(): Promise<void> {
    if (!this.child) return;
    this.state = "draining";
    this.child.send("drain");
    const timer = setTimeout(() => this.child?.kill("SIGKILL"), 30_000);
    await this.exited;
    clearTimeout(timer);
  }

  /** A crash: the process dies at once, its TCP connections reset, nothing is cleaned up. */
  async kill(): Promise<void> {
    if (!this.child) return;
    this.state = "crashed";
    this.child.kill("SIGKILL");
    await this.exited;
  }

  status() {
    return { name: this.name, kind: this.kind, state: this.state, pid: this.child?.pid ?? null, ports: this.ports, upForMs: this.state === "up" ? Date.now() - this.startedAt : 0, starts: this.starts };
  }
}

function log(message: string): void {
  process.stdout.write(`\x1b[1mcluster\x1b[0m │ ${message}\n`);
}

// ---- The nodes ------------------------------------------------------------------------------

const shared = {
  KV_URL: `redis://127.0.0.1:${KV_PORT}`,
  // Every gateway must accept every other gateway's media tokens.
  MEDIA_TOKEN_SECRET: env.MEDIA_TOKEN_SECRET ?? randomBytes(32).toString("hex"),
};

const nodes: Node[] = [new Node("kv", "kv", "kv/src/main.ts", { KV_HOST: "127.0.0.1", KV_PORT: String(KV_PORT) }, { resp: KV_PORT })];
for (let i = 1; i <= ROUTERS; i++) {
  const link = 7200 + i;
  nodes.push(new Node(`r${i}`, "router", "server/src/main.ts", { ...shared, ROLE: "router", SERVER_ID: `r${i}`, LINK_HOST: "127.0.0.1", LINK_PORT: String(link) }, { link }));
}
const gatewayPorts = (i: number) => ({ tcp: 7100 + i, http: 8100 + i });
for (let i = 1; i <= GATEWAYS; i++) {
  const ports = gatewayPorts(i);
  nodes.push(
    new Node(
      `gw${i}`,
      "gateway",
      "server/src/main.ts",
      {
        ...shared,
        ROLE: "gateway",
        SERVER_ID: `gw${i}`,
        HOST: "127.0.0.1", // only the balancer reaches the gateways
        TCP_PORT: String(ports.tcp),
        HTTP_PORT: String(ports.http),
        PROXY_PROTOCOL: "127.0.0.1",
        DRAIN_DELAY_MS: "1500", // > the balancer's check interval × fall
      },
      ports,
    ),
  );
}
const balancerConfig = {
  frontends: [
    { name: "ncp", host: LB_HOST, port: LB_TCP_PORT, target: "tcp" },
    { name: "web", host: LB_HOST, port: LB_HTTP_PORT, target: "http" },
  ],
  backends: Array.from({ length: GATEWAYS }, (_, i) => ({ name: `gw${i + 1}`, host: "127.0.0.1", ports: gatewayPorts(i + 1) })),
  check: { port: "http", path: "/v2/health", intervalMs: 500, timeoutMs: 1_000, rise: 2, fall: 2, tls: haveTls },
  slowStartMs: 3_000,
  admin: { host: "127.0.0.1", port: LB_STATS_PORT },
};
nodes.push(new Node("lb", "balancer", "balancer/src/main.ts", { LB_CONFIG: JSON.stringify(balancerConfig) }, { ncp: LB_TCP_PORT, web: LB_HTTP_PORT, stats: LB_STATS_PORT }));

const byName = new Map(nodes.map((node) => [node.name, node]));

async function balancerStats(): Promise<unknown> {
  try {
    const response = await fetch(`http://127.0.0.1:${LB_STATS_PORT}/stats`);
    return await response.json();
  } catch {
    return null;
  }
}

/** Waits until the balancer has `name` back in rotation (health checks passing). */
async function untilInRotation(name: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const stats = (await balancerStats()) as { backends?: { name: string; state: string }[] } | null;
    if (stats?.backends?.find((backend) => backend.name === name)?.state === "up") return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${name} didn't come back into rotation`);
}

async function restart(node: Node): Promise<void> {
  await node.drain();
  await node.start();
  if (node.kind === "gateway") await untilInRotation(node.name);
}

let deploying = false;
async function rollingDeploy(): Promise<void> {
  deploying = true;
  try {
    for (const node of nodes.filter((n) => n.kind === "router" || n.kind === "gateway")) {
      log(`deploy: restarting ${node.name}`);
      await restart(node);
    }
    log("deploy: done");
  } finally {
    deploying = false;
  }
}

// ---- Control API ----------------------------------------------------------------------------

const control = http.createServer(async (req, res) => {
  const reply = (status: number, value: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(value, null, 2));
  };
  const url = new URL(req.url ?? "/", "http://x");
  try {
    if (req.method === "GET" && url.pathname === "/status") return reply(200, { deploying, nodes: nodes.map((node) => node.status()), balancer: await balancerStats() });
    if (req.method === "POST" && url.pathname === "/shutdown") {
      reply(202, { ok: true });
      return void shutdown();
    }
    if (req.method === "POST" && url.pathname === "/deploy") {
      if (deploying) return reply(409, { error: "a deploy is already running" });
      void rollingDeploy().catch((error: Error) => log(`deploy failed: ${error.message}`));
      return reply(202, { ok: true });
    }
    const match = url.pathname.match(/^\/nodes\/([\w-]+)\/(kill|drain|start|restart)$/);
    const node = match && byName.get(match[1]);
    if (req.method === "POST" && match && node) {
      const action = match[2];
      log(`control: ${action} ${node.name}`);
      const started = Date.now();
      if (action === "kill") await node.kill();
      else if (action === "drain") await node.drain();
      else if (action === "start") await node.start();
      else await restart(node);
      return reply(200, { ok: true, node: node.status(), tookMs: Date.now() - started });
    }
    reply(404, { error: "see the comment at the top of cluster/src/orchestrator.ts" });
  } catch (error) {
    reply(500, { error: (error as Error).message });
  }
});

// ---- Start and stop -------------------------------------------------------------------------

if (!databaseUrl()) {
  console.error("DATABASE_URL is not set. Put it in .env (see .env.example).");
  process.exit(2);
}
log(`PostgreSQL ${describeDatabase(databaseUrl()!)}; ${ROUTERS} router(s), ${GATEWAYS} gateway(s)`);
const started = Date.now();
await byName.get("kv")!.start();
// Routers before gateways, so a gateway has somewhere to send requests from its first client on.
await Promise.all(nodes.filter((node) => node.kind === "router").map((node) => node.start()));
await Promise.all(nodes.filter((node) => node.kind === "gateway").map((node) => node.start()));
await byName.get("lb")!.start();
await new Promise<void>((resolve) => control.listen(CONTROL_PORT, "127.0.0.1", () => resolve()));
const scheme = haveTls ? "https" : "http";
log(`up in ${Date.now() - started} ms`);
log(`clients:  raw TLS ${LB_HOST}:${LB_TCP_PORT}   web ${scheme}://127.0.0.1:${LB_HTTP_PORT}/`);
log(`balancer: http://127.0.0.1:${LB_STATS_PORT}/   control: http://127.0.0.1:${CONTROL_PORT}/status`);
log(`load test: npm run loadgen -- --help`);

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  log("stopping: balancer, gateways, routers, then respd");
  control.close();
  await byName.get("lb")!.drain();
  await Promise.all(nodes.filter((node) => node.kind === "gateway").map((node) => node.drain()));
  await Promise.all(nodes.filter((node) => node.kind === "router").map((node) => node.drain()));
  await byName.get("kv")!.drain();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
process.on("message", (message) => {
  if (message === "drain" || message === "stop") void shutdown();
});
process.send?.({ ready: true });
