/**
 * SQL migration runner.
 *
 * Migrations live in db/migrations/ as NNN_name.sql and are applied in numeric
 * order. Each applied file is recorded in a schema_migrations table with a
 * checksum of its contents, so the runner knows what is pending without
 * inspecting the schema, and warns if an applied file was edited afterwards.
 * The relay (server/) runs `up` every time it starts.
 *
 * Commands (npm run migrate / migrate:status / migrate:baseline):
 *   status               List every migration as applied or pending.
 *   up [--to NNN]        Create the database if it doesn't exist, then apply
 *      [--dry]           pending migrations in order (--dry: only show them).
 *   baseline [--to NNN]  Record migrations as applied WITHOUT running them, to
 *                        adopt the runner on a database whose tables exist.
 * Option --url overrides DATABASE_URL.
 *
 * Each file runs in one transaction with its bookkeeping row, so a failed
 * migration leaves nothing half-applied. Don't put BEGIN/COMMIT in the files.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import pg from "pg";
import { clientConfig, connectionFailure, databaseName, databaseUrl, describeDatabase } from "./index.js";

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "migrations");
const LOCK_ID = 7_310_211; // pg_advisory_lock key: one runner at a time per database

export class MigrationError extends Error {}

interface Migration {
  name: string;
  version: number;
  sql: string;
  checksum: string;
}

type Log = (line: string) => void;

export function listMigrations(): Migration[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d+_.+\.sql$/.test(name))
    .map((name) => {
      const sql = readFileSync(path.join(MIGRATIONS_DIR, name), "utf8");
      return { name, version: Number.parseInt(name, 10), sql, checksum: createHash("sha256").update(sql).digest("hex") };
    })
    .sort((a, b) => a.version - b.version || a.name.localeCompare(b.name));
}

async function connect(url: string, database?: string): Promise<pg.Client> {
  const client = new pg.Client(clientConfig(url, database));
  await client.connect();
  return client;
}

/** Creates the database named in the URL when the server reports it missing. */
export async function createDatabaseIfMissing(url: string, log: Log = console.log): Promise<void> {
  try {
    await (await connect(url)).end();
    return;
  } catch (error) {
    if ((error as { code?: string }).code !== "3D000") throw error; // 3D000: database does not exist
  }
  const name = databaseName(url);
  const admin = await connect(url, "postgres");
  try {
    await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(name)}`);
  } finally {
    await admin.end();
  }
  log(`Created database '${name}'.`);
}

/** Opens a runner connection: takes the advisory lock and makes sure the bookkeeping table exists. */
async function openRunner(url: string): Promise<pg.Client> {
  const client = await connect(url);
  await client.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  return client;
}

async function appliedChecksums(client: pg.Client): Promise<Map<string, string>> {
  const { rows } = await client.query<{ name: string; checksum: string }>("SELECT name, checksum FROM schema_migrations");
  return new Map(rows.map((row) => [row.name, row.checksum]));
}

async function pending(client: pg.Client, to?: number): Promise<Migration[]> {
  const applied = await appliedChecksums(client);
  const result: Migration[] = [];
  for (const migration of listMigrations()) {
    const checksum = applied.get(migration.name);
    if (checksum === undefined) {
      if (to === undefined || migration.version <= to) result.push(migration);
    } else if (checksum !== migration.checksum) {
      console.warn(`Warning: ${migration.name} was edited after it was applied. Add a new migration instead.`);
    }
  }
  return result;
}

const record = (client: pg.Client, migration: Migration) =>
  client.query("INSERT INTO schema_migrations(name, checksum) VALUES($1, $2)", [migration.name, migration.checksum]);

/** Creates the database if needed and applies pending migrations. Resolves to their names. */
export async function applyPending(url: string, { to, dry = false, log = console.log }: { to?: number; dry?: boolean; log?: Log } = {}): Promise<string[]> {
  await createDatabaseIfMissing(url, log);
  const client = await openRunner(url);
  try {
    const targets = await pending(client, to);
    for (const migration of targets) {
      if (dry) {
        log(`Would apply ${migration.name}`);
        continue;
      }
      try {
        await client.query("BEGIN");
        await client.query(migration.sql);
        await record(client, migration);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new MigrationError(`Migration ${migration.name} failed and was rolled back:\n  ${(error as Error).message}`);
      }
      log(`Applied ${migration.name}`);
    }
    return targets.map((migration) => migration.name);
  } finally {
    await client.end();
  }
}

async function status(url: string): Promise<void> {
  const client = await openRunner(url);
  try {
    const applied = await appliedChecksums(client);
    const migrations = listMigrations();
    console.log(`Migrations for the ${describeDatabase(url)}:`);
    for (const migration of migrations) {
      const checksum = applied.get(migration.name);
      const state = checksum === undefined ? "pending" : checksum === migration.checksum ? "applied" : "applied (file edited since!)";
      console.log(`  ${migration.name.padEnd(44)} ${state}`);
    }
    const waiting = migrations.filter((migration) => !applied.has(migration.name)).length;
    console.log(`${migrations.length - waiting} applied, ${waiting} pending.`);
  } finally {
    await client.end();
  }
}

async function baseline(url: string, to?: number): Promise<void> {
  const client = await openRunner(url);
  try {
    const targets = await pending(client, to);
    for (const migration of targets) {
      await record(client, migration);
      console.log(`Recorded ${migration.name} as applied (not run)`);
    }
    if (targets.length === 0) console.log("Nothing to baseline.");
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { to: { type: "string" }, dry: { type: "boolean", default: false }, url: { type: "string" } },
  });
  const command = positionals[0] ?? "status";
  const url = values.url ?? databaseUrl();
  const to = values.to === undefined ? undefined : Number.parseInt(values.to, 10);
  if (!url) {
    console.error("DATABASE_URL is not set. Put it in .env (see .env.example) or pass --url.");
    process.exit(1);
  }
  try {
    if (command === "status") await status(url);
    else if (command === "baseline") await baseline(url, to);
    else if (command === "up") {
      const names = await applyPending(url, { to, dry: values.dry });
      console.log(names.length === 0 ? "Up to date." : `${values.dry ? "Would apply" : "Applied"} ${names.length} migration(s).`);
    } else {
      console.error(`Unknown command "${command}". Use: status | up | baseline`);
      process.exit(1);
    }
  } catch (error) {
    console.error(error instanceof MigrationError ? error.message : connectionFailure(url, error));
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
