/**
 * Starts a real server against a real (throwaway) PostgreSQL database for
 * integration tests. Set TEST_DATABASE_URL to a database the tests may wipe,
 * for example postgresql://postgres:PASSWORD@127.0.0.1:5544/ncp_test. Tests
 * that need it are skipped when it isn't set.
 */
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { applyPending } from "@network-chat/db/migrate";
import pg from "pg";
import { generate } from "selfsigned";
import type { Kv } from "@network-chat/kv";
import { DEFAULT_LIMITS, SINGLE_NODE, type ClusterConfig, type Limits, type ServerConfig } from "../config.js";
import type { Mailer } from "../lib/mailer.js";
import { NcpServer } from "../server.js";

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
export const needsDatabase = TEST_DATABASE_URL ? false : "TEST_DATABASE_URL is not set";

const TABLES = ["backup_keys", "media_uploads", "account_recoveries", "device_link_requests", "link_codes", "one_time_prekeys", "signed_prekeys", "device_lists", "group_receipts", "inbox_entries", "message_payloads", "accepted_sends", "conversation_members", "conversations", "devices", "account_registrations", "accounts"];

let certificate: { cert: string; key: string } | null = null;

async function testCertificate(): Promise<{ cert: string; key: string }> {
  if (!certificate) {
    const pems = await generate([{ name: "commonName", value: "ncp test" }], {
      keyType: "ec",
      curve: "P-256",
      algorithm: "sha256",
      extensions: [{ name: "subjectAltName", altNames: [{ type: 2, value: "localhost" }, { type: 7, ip: "127.0.0.1" }] }],
    });
    certificate = { cert: pems.cert, key: pems.private };
  }
  return certificate;
}

/** Captures verification codes instead of emailing them. */
export class Mailbox implements Mailer {
  readonly codes = new Map<string, string>();
  /** Set to make every email fail, as when the provider is down. */
  down = false;
  async sendVerificationCode(email: string, _username: string, code: string): Promise<void> {
    if (this.down) throw new Error("the provider is down");
    this.codes.set(email, code);
  }
  async sendRecoveryCode(email: string, _username: string, code: string): Promise<void> {
    if (this.down) throw new Error("the provider is down");
    this.codes.set(email, code);
  }
}

export interface LimitOverrides extends Partial<Omit<Limits, "rates">> {
  rates?: Partial<Limits["rates"]>;
}

/** For cluster tests: several harnesses, one per node, sharing a database, a key-value store, and a blob store. */
export interface NodeOptions {
  serverId?: string;
  cluster?: Partial<ClusterConfig>;
  /** Share this store instead of making one from cluster.kvUrl. */
  kv?: Kv;
  /** Empty the database first (default). Every node after the first passes false. */
  fresh?: boolean;
  /** A shared blob store and token key (gateways in a cluster must agree on both). */
  media?: { dir: string; tokenSecret: Buffer };
  /** Believe PROXY protocol headers from these addresses. */
  proxyProtocol?: string[];
  /** Read client addresses from this request header, as behind an HTTP reverse proxy. */
  clientIpHeader?: string;
  /** Space for all blobs together. */
  mediaStorageBytes?: number;
}

export class Harness {
  readonly mailbox = new Mailbox();
  readonly logs: string[] = [];
  server!: NcpServer;
  httpPort = 0;
  tcpPort = 0;
  linkPort = 0;
  cert = "";
  /** The blob store: a fresh temporary directory, deleted by stop(). */
  mediaDir = "";
  private db!: pg.Client;
  private ownsMediaDir = true;

  /** Generous rate limits by default, so tests only meet the limits they set on purpose. */
  static async start(overrides: LimitOverrides = {}, node: NodeOptions = {}): Promise<Harness> {
    const harness = new Harness();
    await harness.init(overrides, node);
    return harness;
  }

  private async init(overrides: LimitOverrides, node: NodeOptions): Promise<void> {
    if (!TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL is not set");
    await applyPending(TEST_DATABASE_URL, { log: () => {} });
    this.db = new pg.Client({ connectionString: TEST_DATABASE_URL });
    await this.db.connect();
    if (node.fresh !== false) await this.db.query(`TRUNCATE ${TABLES.join(", ")} RESTART IDENTITY CASCADE`);
    const tls = await testCertificate();
    this.cert = tls.cert;
    this.ownsMediaDir = !node.media;
    this.mediaDir = node.media?.dir ?? (await mkdtemp(path.join(tmpdir(), "ncp-media-")));
    const generous: Limits["rates"] = {
      send: [10_000, 10_000],
      receipt: [10_000, 10_000],
      typing: [1, 1],
      presenceSubscribe: [10_000, 10_000],
      lookup: [10_000, 10_000],
      groups: [10_000, 10_000],
      keys: [10_000, 10_000],
      media: [10_000, 10_000],
      authPerIp: [10_000, 10_000],
      mediaPerIp: [10_000, 10_000],
      registrationPerIp: [10_000, 10_000],
    };
    const limits: Limits = { ...DEFAULT_LIMITS, ...overrides, rates: { ...generous, ...overrides.rates } };
    const config: ServerConfig = {
      host: "127.0.0.1",
      tcpPort: 0,
      httpPort: 0,
      databaseUrl: TEST_DATABASE_URL,
      tls,
      httpOverTls: false, // so Node's fetch and WebSocket work without a custom CA; raw TCP stays on TLS 1.3
      serverId: node.serverId ?? "test",
      limits,
      media: { dir: this.mediaDir, tokenSecret: node.media?.tokenSecret ?? randomBytes(32), publicUrl: "", maxTotalBytes: node.mediaStorageBytes ?? null },
      webDir: null,
      appOrigins: ["https://localhost"],
      cluster: { ...SINGLE_NODE, heartbeatMs: 200, leaseMs: 1_000, ...node.cluster },
      proxyProtocol: node.proxyProtocol ? { trusted: node.proxyProtocol } : null,
      clientIpHeader: node.clientIpHeader ?? null,
      email: { mode: "log" }, // unused: the mailbox above is the mailer
    };
    const tag = node.serverId ? `[${node.serverId}] ` : "";
    this.server = new NcpServer({ config, mailer: this.mailbox, kv: node.kv, log: (message) => this.logs.push(tag + message) });
    const ports = await this.server.start();
    this.httpPort = ports.httpPort ?? 0;
    this.tcpPort = ports.tcpPort ?? 0;
    this.linkPort = ports.linkPort ?? 0;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.httpPort}`;
  }

  query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values: unknown[] = []): Promise<pg.QueryResult<R>> {
    return this.db.query<R>(text, values);
  }

  /**
   * Adds a device to an account directly in the database, for server tests
   * that need several devices but aren't about linking (SPEC.md §5.8 is tested
   * through the protocol in keys.test.ts).
   */
  async addDevice(accountId: bigint, signingKey: Uint8Array, name = "test device"): Promise<number> {
    const { rows } = await this.db.query<{ device_id: number }>(
      `WITH reserved AS (UPDATE accounts SET next_device_id = next_device_id + 1 WHERE id = $1 RETURNING next_device_id - 1 AS device_id)
       INSERT INTO devices (account_id, device_id, signing_key, name)
       SELECT $1, device_id, $2, $3 FROM reserved
       RETURNING device_id`,
      [accountId.toString(), Buffer.from(signingKey), name],
    );
    return rows[0].device_id;
  }

  private stopped = false;

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await this.server.stop();
    await this.db.end();
    if (this.ownsMediaDir) await rm(this.mediaDir, { recursive: true, force: true });
  }

  /**
   * Creates accounts with one device each straight in the database, much faster
   * than registering, for tests that need many members (they never connect).
   */
  async createAccounts(count: number, prefix: string): Promise<bigint[]> {
    const { rows } = await this.db.query<{ id: string }>(
      `INSERT INTO accounts (username, email)
       SELECT $2 || i, $2 || i || '@example.test' FROM generate_series(1, $1) AS i
       RETURNING id`,
      [count, prefix],
    );
    await this.db.query(
      `INSERT INTO devices (account_id, device_id, signing_key, name)
       SELECT id, 1, decode(md5(id::text) || md5('k' || id::text), 'hex'), 'bulk' FROM unnest($1::bigint[]) AS id`,
      [rows.map((row) => row.id)],
    );
    return rows.map((row) => BigInt(row.id));
  }

  /** Inbox entries waiting for a device. */
  async inboxCount(device: { accountId: bigint; deviceId: number }): Promise<number> {
    const { rows } = await this.db.query<{ n: string }>("SELECT count(*) AS n FROM inbox_entries WHERE account_id = $1 AND device_id = $2", [
      device.accountId.toString(),
      device.deviceId,
    ]);
    return Number(rows[0].n);
  }
}
