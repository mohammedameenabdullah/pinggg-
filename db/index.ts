/**
 * Database configuration: one DATABASE_URL, a shared connection pool, and readable errors.
 *
 * Every TCP connection to PostgreSQL costs a handshake (and a TLS handshake for
 * hosted databases), so the app keeps up to POOL_MAX_SIZE connections open and
 * lends them to requests instead of connecting for every query.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import pg from "pg";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: path.join(ROOT, ".env"), quiet: true }); // real environment variables win

export const CONNECT_TIMEOUT_SECONDS = 10; // used unless DATABASE_URL sets connect_timeout itself
export const POOL_MAX_SIZE = 10;

// PostgreSQL BIGINT arrives as a string by default, since it can exceed 2^53.
// Scripts and tests get plain numbers; the relay asks for exact bigints (PoolOptions.int8).
const INT8_OID = 20;
pg.types.setTypeParser(INT8_OID, (value) => Number(value));

export function databaseUrl(): string | undefined {
  return process.env.DATABASE_URL || undefined;
}

/** Throws unless `url` is a postgres:// or postgresql:// URL. */
export function parseDatabaseUrl(url: string): URL {
  const parsed = new URL(url);
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(`expected postgresql://…, got ${parsed.protocol}//…`);
  }
  return parsed;
}

export function databaseName(url: string): string {
  const parsed = parseDatabaseUrl(url);
  return decodeURIComponent(parsed.pathname.slice(1)) || decodeURIComponent(parsed.username);
}

function connectTimeoutMs(url: string): number {
  const fromUrl = Number(parseDatabaseUrl(url).searchParams.get("connect_timeout"));
  return (fromUrl > 0 ? fromUrl : CONNECT_TIMEOUT_SECONDS) * 1000;
}

/** Client settings for `url`, optionally pointed at a different database on the same server. */
export function clientConfig(url: string, database?: string): pg.ClientConfig {
  const parsed = parseDatabaseUrl(url);
  if (database) parsed.pathname = `/${encodeURIComponent(database)}`;
  return { connectionString: parsed.toString(), connectionTimeoutMillis: connectTimeoutMs(url) };
}

/** Names the database a URL points at, without its password, for logs. */
export function describeDatabase(url: string): string {
  try {
    const parsed = parseDatabaseUrl(url);
    const user = parsed.username ? ` as ${decodeURIComponent(parsed.username)}` : "";
    return `database '${databaseName(url) || "(default)"}' on ${parsed.hostname || "the default host"}${parsed.port ? `:${parsed.port}` : ""}${user}`;
  } catch {
    return "an unreadable DATABASE_URL";
  }
}

type PgError = Error & { code?: string };

// Network failures (Node socket codes) and server-side "can't serve you now" codes.
const UNAVAILABLE_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "57P01", "57P02", "57P03", "53300"]);

/** True when an error means the database can't be reached, so a request should get 503. */
export function isUnavailable(error: unknown): boolean {
  const { code = "", message = "" } = (error ?? {}) as PgError;
  return UNAVAILABLE_CODES.has(code) || code.startsWith("08") || /timeout exceeded when trying to connect|connection terminated/i.test(message);
}

/** Explains a failed connection, with a hint for the common causes. Never includes the password. */
export function connectionFailure(url: string, error: unknown): string {
  const { code = "", message = "" } = (error ?? {}) as PgError;
  const detail = [message, code && !message.includes(code) ? `(${code})` : ""].filter(Boolean).join(" ") || String(error);
  let hint = "Check DATABASE_URL.";
  if (code === "ETIMEDOUT" || /timeout/i.test(message)) {
    hint = `The server didn't answer within ${connectTimeoutMs(url) / 1000} seconds. Check the host and port, and that no firewall or provider IP allow-list blocks this machine.`;
  } else if (code === "ECONNREFUSED") {
    hint = "Nothing is accepting connections there. Check the host and port, and that PostgreSQL is running.";
  } else if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    hint = "The host name couldn't be resolved. Check the host in DATABASE_URL.";
  } else if (code === "28P01" || /password/i.test(message)) {
    hint = "The username or password in DATABASE_URL was rejected. Special characters in the password must be URL-encoded.";
  } else if (code === "42501") {
    hint = "The database doesn't exist and this user can't create it. Create it in pgAdmin or your provider's dashboard.";
  } else if (code === "3D000") {
    hint = "The database doesn't exist. Run `npm run migrate`, which creates it.";
  } else if (/ssl|pg_hba/i.test(message)) {
    hint = "The server may require SSL. Try adding ?sslmode=require to DATABASE_URL.";
  }
  return `Couldn't connect to PostgreSQL (${describeDatabase(url)}).\n  ${detail}\n  ${hint}`;
}

/** Per-pool parsers that turn BIGINT into an exact bigint instead of the default Number. */
const BIGINT_TYPES = {
  getTypeParser: ((oid: number, format?: "text" | "binary") =>
    oid === INT8_OID ? (value: string) => BigInt(value) : pg.types.getTypeParser(oid, format)) as typeof pg.types.getTypeParser,
};

export interface PoolOptions {
  /** How BIGINT columns come back. "bigint" is exact; "number" (the default) suits ids that stay below 2^53. */
  int8?: "number" | "bigint";
  max?: number;
}

/** A connection pool. Idle connections that die (for example when PostgreSQL restarts) are dropped and replaced on demand. */
export function createPool(url: string, options: PoolOptions = {}): pg.Pool {
  const pool = new pg.Pool({
    ...clientConfig(url),
    max: options.max ?? POOL_MAX_SIZE,
    idleTimeoutMillis: 30_000,
    ...(options.int8 === "bigint" ? { types: BIGINT_TYPES } : {}),
  });
  // Without a listener, an error on an idle connection would crash the process.
  pool.on("error", (error) => console.warn(`[db] dropped a pooled connection: ${error.message}`));
  return pool;
}

/** Runs `work` in one transaction on one pooled connection: commit on success, roll back on error. */
export async function transaction<T>(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
