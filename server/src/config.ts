/**
 * Server settings. Every number the protocol specification names lives in
 * `limits` (protocol/SPEC.md §§4-10), so tests can shrink timeouts and
 * windows without touching the code that uses them.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { databaseUrl, ROOT } from "@network-chat/db";
import { DEFAULT_MAX_FRAME_BYTES } from "@network-chat/protocol";

/** What people see it called, in emails too. (frontend/src/components/Brand.tsx names the web app.) */
export const APP_NAME = "pinggg!";

/** [tokens per second, burst size] for a token bucket. */
export type Rate = readonly [perSecond: number, burst: number];

export interface Limits {
  maxFrameBytes: number;
  /** DELIVER frames a device may have unacknowledged (SPEC.md §5.3). */
  deliveryWindow: number;
  heartbeatDefaultMs: number;
  heartbeatMinMs: number;
  heartbeatMaxMs: number;
  /** Extra silence allowed beyond 2 × heartbeat before a peer counts as gone (§7). */
  deadPeerSlackMs: number;
  /** Deadline for each handshake step (§4). */
  handshakeTimeoutMs: number;
  /** Delay before announcing that an account went offline (§6). */
  presenceGraceMs: number;
  /** Unsent bytes a connection may queue before it's dropped as a slow consumer (§5.3). Delivery waits for the socket long before this: it bounds replies. */
  slowConsumerBytes: number;
  /** How long delivery waits for a socket that takes nothing more, before dropping it as a slow consumer (§5.3). */
  slowConsumerMs: number;
  /** Upper bound of the random reconnect delay handed out when shutting down (§8). */
  drainWindowMs: number;
  /** Frames from one connection waiting to be processed before it's dropped. */
  maxQueuedFrames: number;
  inboxTtlMs: number;
  acceptedSendRetentionMs: number;
  maxCiphertextBytes: number;
  maxPerDeviceEntries: number;
  maxReceiptRefs: number;
  maxPresenceSubscriptions: number;
  maxLookupItems: number;
  /** Members per group, the creator included (SPEC.md §5.6). */
  maxGroupMembers: number;
  maxGroupTitle: number;
  /** Accounts in one GROUP_UPDATE change. */
  maxChangeAccounts: number;
  /** How long group receipts are collected before the sender gets one summary. */
  receiptAggregationMs: number;
  groupReceiptRetentionMs: number;
  /** One-time prekeys per KEYS_UPLOAD, and stored per device (SPEC.md §5.7). */
  maxPrekeysPerUpload: number;
  maxStoredPrekeys: number;
  /** Devices on an account's list, the primary included. */
  maxDevices: number;
  /** Link codes and link requests (SPEC.md §5.8). */
  linkCodeTtlMs: number;
  linkRequestTtlMs: number;
  /** The media service (SPEC.md §5.9): largest blob, unfinished uploads per device, lifetimes. */
  maxMediaBytes: number;
  maxUploadsInProgress: number;
  mediaUploadTtlMs: number;
  mediaTtlMs: number;
  mediaTokenTtlMs: number;
  /** An upload chunk that sends nothing for this long is cut off (what arrived is kept). */
  mediaIdleMs: number;
  /** Emailed codes, for registration and for recovery (SPEC.md §5.10, §11). */
  registrationTtlMs: number;
  registrationMaxAttempts: number;
  /** Recovery codes one account can be sent in 24 hours: bounds how many guesses anyone gets. */
  maxRecoveriesPerDay: number;
  maintenanceIntervalMs: number;
  rates: {
    send: Rate;
    receipt: Rate;
    typing: Rate;
    presenceSubscribe: Rate;
    lookup: Rate;
    groups: Rate;
    /** KEYS_UPLOAD, DEVICE_LIST_PUBLISH, LINK_CREATE, BACKUP_KEY_GET. */
    keys: Rate;
    /** MEDIA_TOKEN_GET. */
    media: Rate;
    /** Sign-ins (AUTH) that fail, or are still being checked: a good one gives its token back. */
    authPerIp: Rate;
    /** HTTP requests to /v2/media, per remote address. */
    mediaPerIp: Rate;
    /** Requests to register, recover, or link. A classroom behind one address signs up at once, so not too tight. */
    registrationPerIp: Rate;
  };
}

export const DEFAULT_LIMITS: Limits = {
  maxFrameBytes: DEFAULT_MAX_FRAME_BYTES,
  deliveryWindow: 64,
  heartbeatDefaultMs: 30_000,
  heartbeatMinMs: 10_000,
  heartbeatMaxMs: 300_000,
  deadPeerSlackMs: 5_000,
  handshakeTimeoutMs: 10_000,
  presenceGraceMs: 10_000,
  slowConsumerBytes: 4 * 1024 * 1024,
  slowConsumerMs: 60_000,
  drainWindowMs: 10_000,
  maxQueuedFrames: 1_000,
  inboxTtlMs: 30 * 86_400_000,
  acceptedSendRetentionMs: 7 * 86_400_000,
  maxCiphertextBytes: 64 * 1024,
  maxPerDeviceEntries: 1_024,
  maxReceiptRefs: 256,
  maxPresenceSubscriptions: 64,
  maxLookupItems: 64,
  maxGroupMembers: 1_024,
  maxGroupTitle: 64,
  maxChangeAccounts: 256,
  receiptAggregationMs: 1_000,
  groupReceiptRetentionMs: 30 * 86_400_000,
  maxPrekeysPerUpload: 200,
  maxStoredPrekeys: 1_000,
  maxDevices: 8,
  linkCodeTtlMs: 10 * 60_000,
  linkRequestTtlMs: 10 * 60_000,
  maxMediaBytes: 100 * 1024 * 1024,
  maxUploadsInProgress: 16,
  mediaUploadTtlMs: 24 * 3_600_000,
  mediaTtlMs: 30 * 86_400_000,
  mediaTokenTtlMs: 3_600_000,
  mediaIdleMs: 30_000,
  registrationTtlMs: 15 * 60_000,
  registrationMaxAttempts: 5,
  maxRecoveriesPerDay: 5,
  maintenanceIntervalMs: 60 * 60_000,
  rates: {
    send: [20, 60],
    receipt: [50, 200],
    typing: [1, 1],
    presenceSubscribe: [2, 10],
    lookup: [10, 20],
    groups: [2, 10],
    keys: [1, 20],
    media: [1, 10],
    authPerIp: [5 / 60, 20],
    mediaPerIp: [100, 400],
    registrationPerIp: [20 / 60, 80],
  },
};

export interface ServerConfig {
  host: string;
  /** Raw TLS listener for native and CLI clients (SPEC.md §1). 0 picks a free port. */
  tcpPort: number;
  /** HTTP(S): the bootstrap API and WebSocket upgrades. */
  httpPort: number;
  databaseUrl: string;
  /** Required for the TCP listener. */
  tls: { cert: string; key: string } | null;
  /** Serve HTTP (the API and WebSocket) over TLS too. On whenever `tls` is set, except in tests. */
  httpOverTls: boolean;
  serverId: string;
  limits: Limits;
  media: MediaConfig;
  /** The browser client's build, served at / (null: don't serve it). */
  webDir: string | null;
  /** Origins besides the relay's own whose pages may use the HTTPS API (http/cors.ts): the Android app's. */
  appOrigins: string[];
  cluster: ClusterConfig;
  /**
   * Accept a PROXY protocol header (v1 or v2) from these addresses, so the
   * real client address survives an L4 load balancer. Null: never. Anyone else
   * who sends one simply fails the TLS or HTTP handshake.
   */
  proxyProtocol: { trusted: string[] } | null;
  /**
   * The request header (lower case) in which an HTTP reverse proxy names the
   * client, such as x-real-ip. Null: no such proxy. The HTTP counterpart of
   * the PROXY protocol, for hosts that end TLS and HTTP themselves.
   */
  clientIpHeader: string | null;
  email: EmailConfig;
}

/** Verification codes: printed to the log, or sent through Brevo (lib/mailer.ts). */
export type EmailConfig = { mode: "log" } | { mode: "send"; apiKey: string; senderEmail: string; senderName: string };

export type Role = "gateway" | "router";

export interface ClusterConfig {
  /** A gateway holds client connections; a router runs the message logic. A single relay is both. */
  roles: Role[];
  /** "memory:" for a single relay, or redis://host:port (respd or Redis) shared by every node. */
  kvUrl: string;
  /** Where a router listens for gateways (the internal link). Null: no link, as in a single relay. */
  link: { host: string; port: number; advertise: string | null } | null;
  /**
   * Membership heartbeat, and how long a silent node's lease lasts. Keep the
   * lease longer than the store client's longest wait to reconnect (2 s,
   * kv/src/client.ts): after a store outage, the nodes that are back first
   * would otherwise take the others for dead.
   */
  heartbeatMs: number;
  leaseMs: number;
  /** How long a draining gateway keeps accepting while load balancers notice its failing health check. */
  drainDelayMs: number;
  /** How long a gateway waits for a router's answer. */
  callTimeoutMs: number;
}

export const SINGLE_NODE: ClusterConfig = {
  roles: ["gateway", "router"],
  kvUrl: "memory:",
  link: null,
  heartbeatMs: 1_000,
  leaseMs: 5_000,
  drainDelayMs: 0,
  callTimeoutMs: 15_000,
};

export interface MediaConfig {
  /** Blob store directory: parts/ for uploads in progress, blobs/ for finished ones. */
  dir: string;
  /** HMAC key for media tokens. Every server that checks tokens needs the same one. */
  tokenSecret: Uint8Array;
  /** Where clients should send media requests, if not to this server's HTTPS port (e.g. a CDN or media host). */
  publicUrl: string;
  /** Refuse new uploads once all blobs together would pass this, so they can't fill the disk. Null: no limit. */
  maxTotalBytes: number | null;
}

export class ConfigError extends Error {}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const url = databaseUrl();
  if (!url) throw new ConfigError("DATABASE_URL is not set. Put it in .env (see .env.example).");
  const certPath = path.resolve(ROOT, env.TLS_CERT ?? "data/dev-cert.pem");
  const keyPath = path.resolve(ROOT, env.TLS_KEY ?? "data/dev-key.pem");
  if (Boolean(env.TLS_CERT) !== Boolean(env.TLS_KEY)) throw new ConfigError("TLS_CERT and TLS_KEY must be set together.");
  const haveTls = existsSync(certPath) && existsSync(keyPath);
  if ((env.TLS_CERT || env.TLS_KEY) && !haveTls) throw new ConfigError(`TLS files not found: ${certPath}, ${keyPath}`);
  return {
    host: env.HOST ?? "0.0.0.0",
    tcpPort: Number(env.TCP_PORT ?? 5222),
    httpPort: Number(env.HTTP_PORT ?? env.PORT ?? 8765), // hosting platforms choose the port and pass it in PORT
    databaseUrl: url,
    tls: haveTls ? { cert: readFileSync(certPath, "utf8"), key: readFileSync(keyPath, "utf8") } : null,
    httpOverTls: haveTls,
    serverId: env.SERVER_ID ?? hostname(),
    limits: DEFAULT_LIMITS,
    media: {
      dir: path.resolve(ROOT, env.MEDIA_DIR ?? "data/media"),
      tokenSecret: mediaSecret(env.MEDIA_TOKEN_SECRET),
      publicUrl: (env.MEDIA_PUBLIC_URL ?? "").replace(/\/+$/, ""),
      maxTotalBytes: env.MEDIA_STORAGE_MB ? positive("MEDIA_STORAGE_MB", env.MEDIA_STORAGE_MB) * 1024 * 1024 : null,
    },
    webDir: env.WEB_DIR === "" ? null : path.resolve(ROOT, env.WEB_DIR ?? "frontend/dist"),
    appOrigins: (env.APP_ORIGINS ?? "https://localhost").split(",").map((origin) => origin.trim()).filter(Boolean),
    cluster: clusterConfig(env),
    proxyProtocol: env.PROXY_PROTOCOL ? { trusted: env.PROXY_PROTOCOL.split(",").map((address) => address.trim()).filter(Boolean) } : null,
    clientIpHeader: env.CLIENT_IP_HEADER?.trim().toLowerCase() || null,
    email: emailConfig(env),
  };
}

function positive(name: string, value: string): number {
  const number = Number(value);
  if (!(number > 0)) throw new ConfigError(`${name} must be a number above 0 (not ${value}).`);
  return number;
}

/**
 * EMAIL_MODE: log or send. Unset, it's send in production (NODE_ENV) and log
 * anywhere else. Sending without a key stops the relay at startup: a deployed
 * relay that only logged its codes would look fine, and nobody could sign up.
 */
function emailConfig(env: NodeJS.ProcessEnv): EmailConfig {
  const mode = env.EMAIL_MODE?.trim().toLowerCase() || (env.NODE_ENV === "production" ? "send" : "log");
  if (mode === "log") return { mode };
  if (mode !== "send") throw new ConfigError(`EMAIL_MODE must be log or send (not ${env.EMAIL_MODE}).`);
  const apiKey = env.BREVO_API_KEY?.trim();
  const senderEmail = env.BREVO_SENDER_EMAIL?.trim();
  if (!apiKey || !senderEmail) {
    throw new ConfigError("Sending verification codes needs BREVO_API_KEY and BREVO_SENDER_EMAIL (a sender verified in Brevo). EMAIL_MODE=log prints the codes in this log instead.");
  }
  return { mode, apiKey, senderEmail, senderName: env.BREVO_SENDER_NAME?.trim() || APP_NAME };
}

/**
 * ROLE: all (default), gateway, or router. KV_URL: memory: (default) or
 * redis://host:port. LINK_PORT / LINK_HOST / LINK_ADVERTISE: a router's
 * internal link. DRAIN_DELAY_MS: see ClusterConfig.
 */
function clusterConfig(env: NodeJS.ProcessEnv): ClusterConfig {
  const role = (env.ROLE ?? "all").toLowerCase();
  const roles: Role[] = role === "all" ? ["gateway", "router"] : role === "gateway" ? ["gateway"] : role === "router" ? ["router"] : [];
  if (roles.length === 0) throw new ConfigError(`ROLE must be all, gateway, or router (not ${env.ROLE}).`);
  const kvUrl = env.KV_URL || "memory:";
  if (kvUrl !== "memory:" && !kvUrl.startsWith("redis://")) throw new ConfigError(`KV_URL must be memory: or redis://host:port (not ${kvUrl}).`);
  if (roles.length === 1 && kvUrl === "memory:") throw new ConfigError(`ROLE=${role} needs KV_URL=redis://… shared with the other nodes (memory: is only for a single relay).`);
  const linkPort = env.LINK_PORT ? Number(env.LINK_PORT) : null;
  if (role === "router" && linkPort === null) throw new ConfigError("ROLE=router needs LINK_PORT, where gateways reach it.");
  const linkHost = env.LINK_HOST ?? "127.0.0.1";
  return {
    ...SINGLE_NODE,
    roles,
    kvUrl,
    link: linkPort === null ? null : { host: linkHost, port: linkPort, advertise: env.LINK_ADVERTISE ?? null },
    drainDelayMs: Number(env.DRAIN_DELAY_MS ?? (kvUrl === "memory:" ? 0 : 3_000)),
  };
}

/**
 * MEDIA_TOKEN_SECRET: at least 32 bytes, as hex or base64url. Without it a
 * random key is made at startup, so tokens stop working when the server
 * restarts and clients simply ask for new ones.
 */
function mediaSecret(value: string | undefined): Uint8Array {
  if (!value) return randomBytes(32);
  const bytes = /^[0-9a-f]+$/i.test(value) && value.length % 2 === 0 ? Buffer.from(value, "hex") : Buffer.from(value, "base64url");
  if (bytes.length < 32) throw new ConfigError("MEDIA_TOKEN_SECRET must be at least 32 bytes (64 hex digits).");
  return bytes;
}
