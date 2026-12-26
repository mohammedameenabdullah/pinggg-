/**
 * Accounts for simulated devices, written straight into PostgreSQL (much
 * faster than registering thousands over HTTP, and registration is rate
 * limited per address on purpose). Each device's Ed25519 key comes from its
 * index, so every run, and every process, derives the same keys.
 */
import { createHash, createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import type pg from "pg";

export interface SimAccount {
  index: number;
  accountId: bigint;
  deviceId: number;
  privateKey: KeyObject;
}

/** An Ed25519 private key is a 32-byte seed; PKCS#8 just wraps it in a fixed 16-byte DER prefix. */
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export function deviceKey(prefix: string, index: number): { privateKey: KeyObject; publicKey: Buffer } {
  const seed = createHash("sha256").update(`ncp-load:${prefix}:${index}`).digest();
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: "der", type: "pkcs8" });
  const publicKey = Buffer.from(createPublicKey(privateKey).export({ format: "jwk" }).x!, "base64url");
  return { privateKey, publicKey };
}

/** Creates (or reuses) `count` accounts named `${prefix}${i}` with one device each, and empties their inboxes. */
export async function seedAccounts(pool: pg.Pool, prefix: string, count: number): Promise<SimAccount[]> {
  const usernames = Array.from({ length: count }, (_, i) => `${prefix}${i}`);
  await pool.query(
    `INSERT INTO accounts (username, email)
     SELECT u, u || '@load.test' FROM unnest($1::text[]) AS u
     ON CONFLICT DO NOTHING`,
    [usernames],
  );
  const { rows } = await pool.query<{ id: string; username: string }>("SELECT id, username FROM accounts WHERE username = ANY($1::text[])", [usernames]);
  const idOf = new Map(rows.map((row) => [row.username, BigInt(row.id)]));
  const accounts = usernames.map((username, index) => {
    const accountId = idOf.get(username);
    if (accountId === undefined) throw new Error(`couldn't create ${username} (taken by a different email?)`);
    return { index, accountId, deviceId: 1, ...deviceKey(prefix, index) };
  });
  const ids = accounts.map((account) => account.accountId.toString());
  await pool.query(
    `INSERT INTO devices (account_id, device_id, signing_key, name)
     SELECT id, 1, key, 'load generator' FROM unnest($1::bigint[], $2::bytea[]) AS t(id, key)
     ON CONFLICT (account_id, device_id) DO UPDATE SET signing_key = EXCLUDED.signing_key, revoked_at = NULL`,
    [ids, accounts.map((account) => account.publicKey)],
  );
  await pool.query("UPDATE accounts SET next_device_id = GREATEST(next_device_id, 2) WHERE id = ANY($1::bigint[])", [ids]);
  await pool.query("DELETE FROM inbox_entries WHERE account_id = ANY($1::bigint[])", [ids]); // nothing left over from earlier runs
  return accounts.map(({ index, accountId, deviceId, privateKey }) => ({ index, accountId, deviceId, privateKey }));
}
