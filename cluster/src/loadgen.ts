/**
 * `npm run loadgen`: simulated devices over raw TLS against the cluster (or a
 * single relay), and what happens to them when something breaks.
 *
 * Each simulated device is a real NCP/2 client: TLS 1.3 with ALPN ncp/2,
 * HELLO, an Ed25519-signed AUTH, heartbeats, DELIVER_ACKs, and reconnects
 * that honour BYE's retry_after_ms or back off exponentially with jitter.
 * Devices are paired, and each sends to its partner at --rate messages a
 * second. A message carries its send time, so the receiver measures delivery
 * latency: sender → balancer → gateway → router → PostgreSQL inbox → pub/sub
 * hint → the recipient's gateway → recipient.
 *
 * Every device connects from its own loopback address (127.1.x.y; all of
 * 127.0.0.0/8 is loopback), as real phones have their own addresses. The
 * balancer passes that on in its PROXY header, so the per-address sign-in
 * limit sees thousands of clients, not one.
 *
 * Scenarios (--scenario), each after --warmup seconds of steady load:
 *   steady         nothing breaks
 *   kill           crash gateway gw1 (SIGKILL), start it again after --down seconds
 *   drain          restart gw1 gracefully, as a deploy would
 *   router-crash   crash router r1, start it again after --down seconds
 *   deploy         rolling restart of every gateway and router
 *   kv-restart     crash respd and start it again (soft state is rebuilt)
 *
 * The report: connections per gateway, messages a second, p50/p99 delivery
 * latency, how long the devices took to reconnect and the backlog to clear,
 * and a loss check: every message the server acknowledged must arrive.
 */
import { performance } from "node:perf_hooks";
import { randomInt, sign, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { createPool, databaseUrl } from "@network-chat/db";
import {
  authTranscript,
  Bye_Reason,
  decodeFrame,
  directConversationId,
  encodeMessage,
  FrameDecoder,
  FrameType,
  Kind,
  ProtocolError_Code,
  uuidv7,
  type DecodedFrame,
} from "@network-chat/protocol";
import { seedAccounts, type SimAccount } from "./seed.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// ---- Options --------------------------------------------------------------------------------

const HELP = `npm run loadgen -- [options]
  --devices N      simulated devices (default 2000; Windows has ~16k ephemeral ports, and each device uses two)
  --rate R         messages per device per second (default 1)
  --size B         ciphertext bytes per message (default 64)
  --scenario S     steady | kill | drain | router-crash | deploy | kv-restart (default steady)
  --warmup S       seconds of steady load before the scenario (default 15)
  --duration S     seconds to run in all (default 60)
  --down S         for kill and router-crash: seconds before starting the node again (default 3)
  --ramp N         new connections per second while starting (default 300)
  --target H:P     where to connect (default 127.0.0.1:7443, the balancer)
  --control URL    the orchestrator's control API (default http://127.0.0.1:7000)
  --prefix P       account name prefix (default load)
  --out FILE       write the full results as JSON (default cluster/results/<scenario>-<time>.json)`;

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (arg === "--help" || arg === "-h") {
    console.log(HELP);
    process.exit(0);
  }
  if (arg.startsWith("--")) args.set(arg.slice(2), process.argv[++i] ?? "");
}
const option = (name: string, fallback: string) => args.get(name) ?? fallback;
const DEVICES = Number(option("devices", "2000")) & ~1; // pairs
const RATE = Number(option("rate", "1"));
const SIZE = Math.max(20, Number(option("size", "64")));
const SCENARIO = option("scenario", "steady");
const WARMUP_S = Number(option("warmup", "15"));
const DURATION_S = Number(option("duration", "60"));
const DOWN_S = Number(option("down", "3"));
const RAMP = Number(option("ramp", "300"));
const [TARGET_HOST, TARGET_PORT] = option("target", "127.0.0.1:7443").split(":");
const CONTROL = option("control", "http://127.0.0.1:7000");
const PREFIX = option("prefix", "load");
const SCENARIOS = ["steady", "kill", "drain", "router-crash", "deploy", "kv-restart"];
if (!SCENARIOS.includes(SCENARIO)) throw new Error(`--scenario must be one of ${SCENARIOS.join(", ")}`);

const RUN_ID = randomInt(1, 2 ** 31);
const ca = readFileSync(path.join(ROOT, process.env.TLS_CERT ?? "data/dev-cert.pem"));

// ---- Measurements ---------------------------------------------------------------------------

const ERROR_NAMES = ProtocolError_Code as unknown as Record<number, string>;

class Window {
  sent = 0;
  acked = 0;
  delivered = 0;
  latencies: number[] = [];
  errors = new Map<string, number>();
  reconnects = 0;
}

const totals = { sent: 0, acked: 0, delivered: 0, duplicates: 0, resent: 0, reconnects: 0, byes: new Map<string, number>(), drops: 0, errors: new Map<string, number>() };
let window = new Window();
/** Every message the server acknowledged, until it arrives (key → first sent): what's left at the end was lost. */
const awaiting = new Map<string, number>();
const deliveredKeys = new Set<string>();
const ackedKeys = new Set<string>();
let doubleAcks = 0;
const phaseLatencies = { before: [] as number[], during: [] as number[], after: [] as number[] };
let phase: keyof typeof phaseLatencies = "before";

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

const count = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);

// ---- A simulated device ---------------------------------------------------------------------

class SimDevice {
  socket: tls.TLSSocket | null = null;
  ready = false;
  gateway = "";
  private nextId = 1;
  private attempts = 0;
  private retryAfterMs = -1;
  private highestSeq = 0n;
  private ackedSeq = 0n;
  private ackScheduled = false;
  private msgNo = 0;
  /** SENDs not yet acknowledged, by frame id: resent with the same msg_id after a reconnect (SEND is idempotent). */
  private readonly unacked = new Map<number, { key: string; sentAt: number; frame: (id: number) => Uint8Array }>();
  peer!: SimDevice;
  readonly localAddress: string;
  /** Heartbeats (SPEC.md §7), as NcpClient does them: from WELCOME, checked by one shared timer. */
  private heartbeatMs = 30_000;
  private lastReceivedAt = 0;
  private lastPingAt = 0;
  stopped = false;

  constructor(readonly account: SimAccount) {
    // 127.1.0.1 onwards: one loopback address per device.
    const n = account.index + 1;
    this.localAddress = `127.1.${(n >> 8) & 255}.${n & 255}`;
  }

  get conversation(): Uint8Array {
    return directConversationId(this.account.accountId, this.peer.account.accountId);
  }

  connect(): void {
    if (this.stopped) return;
    // TCP from this device's own address, then TLS on top of it.
    const tcp = net.connect({ host: TARGET_HOST, port: Number(TARGET_PORT), localAddress: this.localAddress, noDelay: true });
    tcp.on("error", () => {});
    const socket = tls.connect({ socket: tcp, ca, servername: "localhost", ALPNProtocols: ["ncp/2"] });
    this.socket = socket;
    const decoder = new FrameDecoder();
    socket.once("secureConnect", () => this.write(encodeMessage(FrameType.HELLO, { versions: [2], clientName: "ncp-loadgen", keepaliveHintMs: 30_000 }, this.nextId++)));
    socket.on("data", (chunk: Buffer) => {
      this.lastReceivedAt = Date.now();
      try {
        for (const frame of decoder.push(chunk)) {
          const decoded = decodeFrame(frame);
          if (decoded) this.received(decoded);
        }
      } catch (error) {
        count(totals.errors, `client decode: ${(error as Error).message}`);
        socket.destroy();
      }
    });
    socket.on("error", () => {});
    socket.once("close", () => this.closed(socket));
  }

  private write(bytes: Uint8Array): void {
    if (this.socket && !this.socket.destroyed) this.socket.write(bytes);
  }

  private received(frame: DecodedFrame): void {
    switch (frame.type) {
      case FrameType.WELCOME: {
        this.gateway = frame.message.serverId;
        this.heartbeatMs = frame.message.heartbeatMs || this.heartbeatMs;
        const signature = sign(null, authTranscript(frame.message.serverNonce, this.account.accountId, this.account.deviceId), this.account.privateKey);
        return this.write(encodeMessage(FrameType.AUTH, { accountId: this.account.accountId, deviceId: this.account.deviceId, signature }, this.nextId++));
      }
      case FrameType.AUTH_OK:
        this.ready = true;
        this.attempts = 0;
        this.retryAfterMs = -1;
        this.highestSeq = this.ackedSeq = 0n;
        for (const [id, pending] of [...this.unacked]) {
          // Same msg_id, new frame id: the router recognises it and answers with the original SEND_ACK.
          this.unacked.delete(id);
          const newId = this.nextId++;
          this.unacked.set(newId, pending);
          totals.resent++;
          this.write(pending.frame(newId));
        }
        return;
      case FrameType.PING:
        return this.write(encodeMessage(FrameType.PONG, { nonce: frame.message.nonce }, frame.id));
      case FrameType.SEND_ACK: {
        const pending = this.unacked.get(frame.id);
        if (!pending) return;
        this.unacked.delete(frame.id);
        if (ackedKeys.has(pending.key)) doubleAcks++;
        ackedKeys.add(pending.key);
        totals.acked++;
        window.acked++;
        if (!deliveredKeys.has(pending.key)) awaiting.set(pending.key, pending.sentAt);
        return;
      }
      case FrameType.ERROR: {
        const name = ERROR_NAMES[frame.message.code] ?? String(frame.message.code);
        count(totals.errors, name);
        count(window.errors, name);
        const pending = this.unacked.get(frame.id);
        if (pending && (frame.message.code === ProtocolError_Code.OVERLOADED || frame.message.code === ProtocolError_Code.RATE_LIMITED)) {
          // Try again later, as a real client would; same msg_id.
          this.unacked.delete(frame.id);
          setTimeout(() => {
            if (!this.ready) return void this.unacked.set(-randomInt(1, 2 ** 30), pending);
            const id = this.nextId++;
            this.unacked.set(id, pending);
            totals.resent++;
            this.write(pending.frame(id));
          }, frame.message.retryAfterMs || 500);
        }
        return;
      }
      case FrameType.DELIVER: {
        if (frame.message.seq > this.highestSeq) this.highestSeq = frame.message.seq;
        this.scheduleAck();
        const body = frame.message.envelope?.body;
        if (body?.case !== "ciphertext" || body.value.length < 20) return;
        const view = new DataView(body.value.buffer, body.value.byteOffset, body.value.byteLength);
        if (view.getUint32(8) !== RUN_ID) return; // from an earlier run
        const key = `${view.getUint32(12)}:${view.getUint32(16)}`;
        if (deliveredKeys.has(key)) {
          totals.duplicates++; // at-least-once: redelivered after a reconnect; a real client drops it by msg_id
          return;
        }
        deliveredKeys.add(key);
        awaiting.delete(key);
        const latency = performance.now() - view.getFloat64(0);
        totals.delivered++;
        window.delivered++;
        window.latencies.push(latency);
        phaseLatencies[phase].push(latency);
        return;
      }
      case FrameType.BYE:
        count(totals.byes, Bye_Reason[frame.message.reason] ?? String(frame.message.reason));
        this.retryAfterMs = frame.message.retryAfterMs;
        return;
    }
  }

  /** One cumulative ack per batch of DELIVERs. */
  private scheduleAck(): void {
    if (this.ackScheduled) return;
    this.ackScheduled = true;
    setImmediate(() => {
      this.ackScheduled = false;
      if (this.highestSeq > this.ackedSeq) {
        this.ackedSeq = this.highestSeq;
        this.write(encodeMessage(FrameType.DELIVER_ACK, { upToSeq: this.highestSeq }));
      }
    });
  }

  sendOne(): void {
    if (!this.ready) return;
    const msgNo = ++this.msgNo;
    const ciphertext = new Uint8Array(SIZE);
    const view = new DataView(ciphertext.buffer);
    view.setFloat64(0, performance.now());
    view.setUint32(8, RUN_ID);
    view.setUint32(12, this.account.index);
    view.setUint32(16, msgNo);
    const msgId = uuidv7();
    const conversationId = this.conversation;
    const target = { accountId: this.peer.account.accountId, deviceId: this.peer.account.deviceId, ciphertext };
    const frame = (id: number) => encodeMessage(FrameType.SEND, { msgId, conversationId, kind: Kind.MESSAGE, body: { case: "perDevice", value: { entries: [target] } } }, id);
    const id = this.nextId++;
    this.unacked.set(id, { key: `${this.account.index}:${msgNo}`, sentAt: Date.now(), frame });
    totals.sent++;
    window.sent++;
    this.write(frame(id));
  }

  get pendingSends(): number {
    return this.unacked.size;
  }

  /** The oldest send still waiting for its SEND_ACK. */
  oldestUnacked(): number {
    let oldest = Infinity;
    for (const pending of this.unacked.values()) if (pending.sentAt < oldest) oldest = pending.sentAt;
    return oldest;
  }

  /** Debugging: what's still waiting for a SEND_ACK. */
  stuck(): string[] {
    return [...this.unacked].map(([id, pending]) => `${this.account.index} frame ${id} msg ${pending.key} ready=${this.ready} delivered=${deliveredKeys.has(pending.key)} acked=${ackedKeys.has(pending.key)}`);
  }

  /** Called every second: PING after a quiet interval; give up on a server silent for two. */
  heartbeat(now: number): void {
    if (!this.ready || !this.socket) return;
    const idle = now - this.lastReceivedAt;
    if (idle >= 2 * this.heartbeatMs + 5_000) {
      count(totals.errors, "server silent");
      this.socket.destroy();
    } else if (idle >= this.heartbeatMs && this.lastPingAt <= this.lastReceivedAt) {
      this.lastPingAt = now;
      this.write(encodeMessage(FrameType.PING, { nonce: randomBytes(8) }, this.nextId++));
    }
  }

  private closed(socket: tls.TLSSocket): void {
    if (this.socket !== socket) return;
    const wasReady = this.ready;
    this.ready = false;
    this.socket = null;
    if (this.stopped) return;
    if (wasReady && this.retryAfterMs < 0) totals.drops++; // closed without a BYE: a crash, as far as we can tell
    totals.reconnects++;
    window.reconnects++;
    // BYE said when to come back (spread out by the server); otherwise exponential backoff with full jitter.
    const delay = this.retryAfterMs >= 0 ? this.retryAfterMs + randomInt(0, 250) : randomInt(0, Math.min(5_000, 250 * 2 ** this.attempts) + 1);
    this.attempts++;
    this.retryAfterMs = -1;
    setTimeout(() => this.connect(), delay);
  }

  stop(): void {
    this.stopped = true;
    if (this.socket) this.socket.end(encodeMessage(FrameType.BYE, { reason: Bye_Reason.CLIENT_QUIT, message: "load test over", retryAfterMs: 0 }));
  }
}

// ---- Run ------------------------------------------------------------------------------------

async function control(action: string): Promise<void> {
  const response = await fetch(`${CONTROL}${action}`, { method: "POST" });
  if (!response.ok) throw new Error(`control ${action}: HTTP ${response.status} ${await response.text()}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

if (!databaseUrl()) throw new Error("DATABASE_URL is not set (the load generator seeds its accounts there)");
const pool = createPool(databaseUrl()!);
console.log(`seeding ${DEVICES} accounts (${PREFIX}0..${PREFIX}${DEVICES - 1})…`);
const accounts = await seedAccounts(pool, PREFIX, DEVICES);
await pool.end();
const devices = accounts.map((account) => new SimDevice(account));
for (let i = 0; i < devices.length; i += 2) {
  devices[i].peer = devices[i + 1];
  devices[i + 1].peer = devices[i];
}

const heartbeats = setInterval(() => {
  const now = Date.now();
  for (const device of devices) device.heartbeat(now);
}, 1_000);

console.log(`connecting ${DEVICES} devices to ${TARGET_HOST}:${TARGET_PORT} at ${RAMP}/s…`);
const startedAt = Date.now();
for (let i = 0; i < devices.length; i++) {
  devices[i].connect();
  if ((i + 1) % Math.max(1, Math.round(RAMP / 10)) === 0) await sleep(100);
}
while (devices.some((device) => !device.ready) && Date.now() - startedAt < 120_000) await sleep(100);
const connectedIn = Date.now() - startedAt;
console.log(`${devices.filter((d) => d.ready).length}/${DEVICES} connected in ${connectedIn} ms; scenario ${SCENARIO} after ${WARMUP_S} s`);

// Each device sends at RATE, starting at a random phase so the load is smooth.
const intervalMs = 1000 / RATE;
const timers = new Map<SimDevice, NodeJS.Timeout>();
const senders = devices.map((device) => {
  const start = setTimeout(() => {
    device.sendOne();
    timers.set(device, setInterval(() => device.sendOne(), intervalMs));
  }, randomInt(0, Math.max(1, Math.round(intervalMs))));
  return start;
});

interface Second {
  t: number;
  connected: number;
  perGateway: Record<string, number>;
  sent: number;
  acked: number;
  delivered: number;
  p50: number;
  p99: number;
  reconnects: number;
  errors: Record<string, number>;
  pending: number;
}
const series: Second[] = [];
const events: { t: number; what: string }[] = [];
const runStart = Date.now();
const elapsed = () => (Date.now() - runStart) / 1000;

const reporter = setInterval(() => {
  const w = window;
  window = new Window();
  const sorted = w.latencies.sort((a, b) => a - b);
  const perGateway: Record<string, number> = {};
  let connected = 0;
  let pending = 0;
  for (const device of devices) {
    pending += device.pendingSends;
    if (!device.ready) continue;
    connected++;
    perGateway[device.gateway] = (perGateway[device.gateway] ?? 0) + 1;
  }
  const second: Second = {
    t: Math.round(elapsed()),
    connected,
    perGateway,
    sent: w.sent,
    acked: w.acked,
    delivered: w.delivered,
    p50: percentile(sorted, 50),
    p99: percentile(sorted, 99),
    reconnects: w.reconnects,
    errors: Object.fromEntries(w.errors),
    pending,
  };
  series.push(second);
  const gateways = Object.keys(perGateway)
    .sort()
    .map((name) => `${name} ${perGateway[name]}`)
    .join("  ");
  const errors = w.errors.size ? `  errors ${[...w.errors].map(([k, v]) => `${k}:${v}`).join(",")}` : "";
  console.log(
    `t=${String(second.t).padStart(3)}s  conn ${String(connected).padStart(5)}/${DEVICES} [${gateways}]  sent ${w.sent}/s  delivered ${w.delivered}/s  p50 ${second.p50.toFixed(1)} ms  p99 ${second.p99.toFixed(1)} ms  reconnects ${w.reconnects}  pending ${pending}${errors}`,
  );
}, 1000);

const allConnected = () => devices.every((device) => device.ready);
const backlogClear = () => devices.every((device) => device.pendingSends === 0) && awaiting.size === 0;

/** True if some message has gone unacknowledged or undelivered for longer than `ms`. */
function overdue(ms: number): boolean {
  const limit = Date.now() - ms;
  for (const sentAt of awaiting.values()) if (sentAt < limit) return true;
  return devices.some((device) => device.oldestUnacked() < limit);
}

interface Recovery {
  /** Did anything visibly break: a device disconnected, or a message overdue by over a second? */
  disrupted: boolean;
  /** From the event until every device was connected again. */
  reconnectedMs: number | null;
  /** From the event until service was normal again: all connected, nothing overdue. */
  recoveredMs: number | null;
}

/**
 * Watches from the event until the service is back to normal for good: the
 * action finished (a deploy is many steps) and everything has stayed normal
 * for 3 s. Recovery is when the last disruption ended. With GOAWAY and BYE
 * doing their job there may be none to see.
 */
async function measureRecovery(since: number, until: () => boolean): Promise<Recovery> {
  const result: Recovery = { disrupted: false, reconnectedMs: null, recoveredMs: null };
  let dropped = false;
  let reconnectedAt: number | null = null;
  let normalSince: number | null = null;
  const end = runStart + DURATION_S * 1000;
  while (Date.now() < end) {
    const now = Date.now();
    const connected = allConnected();
    if (!connected) {
      dropped = true;
      reconnectedAt = null;
    } else if (dropped && reconnectedAt === null) reconnectedAt = now;
    if (!connected || overdue(1_000)) {
      result.disrupted = true;
      normalSince = null;
    } else if (normalSince === null) normalSince = now;
    if (until() && normalSince !== null && now - normalSince >= 3_000) break;
    await sleep(25);
  }
  if (reconnectedAt !== null) result.reconnectedMs = reconnectedAt - since;
  if (result.disrupted && normalSince !== null) result.recoveredMs = normalSince - since;
  return result;
}

await sleep(WARMUP_S * 1000);
let recovery: Recovery = { disrupted: false, reconnectedMs: null, recoveredMs: null };
let eventAt = Date.now();
if (SCENARIO !== "steady") {
  phase = "during";
  eventAt = Date.now();
  events.push({ t: elapsed(), what: SCENARIO });
  console.log(`>>> ${SCENARIO}`);
  let actionDone = false;
  const recovering = measureRecovery(eventAt, () => actionDone);
  if (SCENARIO === "kill") {
    await control("/nodes/gw1/kill");
    await sleep(DOWN_S * 1000);
    events.push({ t: elapsed(), what: "start gw1" });
    await control("/nodes/gw1/start");
  } else if (SCENARIO === "drain") {
    await control("/nodes/gw1/restart");
  } else if (SCENARIO === "router-crash") {
    await control("/nodes/r1/kill");
    await sleep(DOWN_S * 1000);
    events.push({ t: elapsed(), what: "start r1" });
    await control("/nodes/r1/start");
  } else if (SCENARIO === "deploy") {
    await control("/deploy");
  } else if (SCENARIO === "kv-restart") {
    await control("/nodes/kv/kill");
    await sleep(DOWN_S * 1000);
    events.push({ t: elapsed(), what: "start kv" });
    await control("/nodes/kv/start");
  }
  if (SCENARIO === "deploy") {
    // /deploy answers at once and runs in the background: wait for every node to be up again.
    await sleep(1_000);
    for (;;) {
      const status = (await (await fetch(`${CONTROL}/status`)).json()) as { deploying: boolean };
      if (!status.deploying) break;
      await sleep(250);
    }
  }
  events.push({ t: elapsed(), what: "action done" });
  actionDone = true;
  recovery = await recovering;
  events.push({ t: elapsed(), what: "recovered" });
  phase = "after";
}
const remaining = runStart + DURATION_S * 1000 - Date.now();
if (remaining > 0) await sleep(remaining);

// Stop sending, give the last messages time to arrive, then check nothing was lost.
for (const timer of senders) clearTimeout(timer);
for (const timer of timers.values()) clearInterval(timer);
const drainDeadline = Date.now() + 15_000;
while (!backlogClear() && Date.now() < drainDeadline) await sleep(100);
clearInterval(reporter);
clearInterval(heartbeats);
for (const device of devices) device.stop();

const steady = series.filter((s) => s.t > 3 && s.t <= WARMUP_S);
const avg = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : NaN);
const summarize = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return { count: sorted.length, p50: percentile(sorted, 50), p90: percentile(sorted, 90), p99: percentile(sorted, 99), max: sorted[sorted.length - 1] ?? NaN };
};
const lastPerGateway = steady.at(-1)?.perGateway ?? {};
const results = {
  scenario: SCENARIO,
  devices: DEVICES,
  ratePerDevice: RATE,
  size: SIZE,
  target: `${TARGET_HOST}:${TARGET_PORT}`,
  connectedInMs: connectedIn,
  steady: {
    perGateway: lastPerGateway,
    sentPerSecond: avg(steady.map((s) => s.sent)),
    deliveredPerSecond: avg(steady.map((s) => s.delivered)),
  },
  latencyMs: { before: summarize(phaseLatencies.before), during: summarize(phaseLatencies.during), after: summarize(phaseLatencies.after) },
  recovery,
  totals: {
    sent: totals.sent,
    acked: totals.acked,
    delivered: totals.delivered,
    lost: awaiting.size,
    duplicates: totals.duplicates,
    resent: totals.resent,
    reconnects: totals.reconnects,
    droppedWithoutBye: totals.drops,
    byes: Object.fromEntries(totals.byes),
    errors: Object.fromEntries(totals.errors),
  },
  events,
  series,
};

const stuck = devices.flatMap((device) => device.stuck());
if (stuck.length || doubleAcks) console.log(`unacknowledged at the end: ${stuck.length}; acknowledged twice: ${doubleAcks}\n  ${stuck.slice(0, 10).join("\n  ")}`);
const fmt = (n: number) => (Number.isFinite(n) ? n.toFixed(1) : "-");
console.log("\n=== results ===");
console.log(`devices ${DEVICES} at ${RATE} msg/s each; connected in ${connectedIn} ms`);
console.log(`connections per gateway (steady): ${Object.entries(lastPerGateway).sort().map(([k, v]) => `${k} ${v}`).join(", ")}`);
console.log(`steady throughput: ${fmt(results.steady.sentPerSecond)} sent/s, ${fmt(results.steady.deliveredPerSecond)} delivered/s`);
for (const name of ["before", "during", "after"] as const) {
  const l = results.latencyMs[name];
  if (l.count) console.log(`latency ${name.padEnd(6)}: p50 ${fmt(l.p50)} ms  p90 ${fmt(l.p90)} ms  p99 ${fmt(l.p99)} ms  max ${fmt(l.max)} ms  (${l.count} messages)`);
}
if (SCENARIO !== "steady") {
  console.log(
    recovery.disrupted
      ? `recovery: devices reconnected after ${recovery.reconnectedMs ?? "(none dropped)"} ms; service normal again after ${recovery.recoveredMs ?? "(not within the run)"} ms`
      : "recovery: no disruption seen (no device dropped, no message over a second late)",
  );
}
console.log(
  `messages: ${totals.sent} sent, ${totals.acked} acknowledged, ${totals.delivered} delivered, ${awaiting.size} lost, ${totals.duplicates} redelivered, ${totals.resent} resent; ` +
    `${totals.reconnects} reconnects (${totals.drops} without BYE); BYE ${JSON.stringify(results.totals.byes)}; errors ${JSON.stringify(results.totals.errors)}`,
);
const out = args.get("out") ?? path.join(ROOT, "cluster/results", `${SCENARIO}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
if (!existsSync(path.dirname(out))) mkdirSync(path.dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(results, null, 2));
console.log(`full results: ${path.relative(process.cwd(), out)}`);
setTimeout(() => process.exit(awaiting.size === 0 ? 0 : 1), 500);
