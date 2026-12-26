/**
 * Every SQL statement the server runs. Callers deal in bigints and byte arrays;
 * nothing here knows about frames or sockets.
 */
import { transaction } from "@network-chat/db";
import type pg from "pg";

export interface DeviceAddress {
  accountId: bigint;
  deviceId: number;
}

export interface DeviceRecord {
  deviceId: number;
  signingKey: Uint8Array;
  name: string;
  createdAt: Date;
}

export interface InboxItem extends DeviceAddress {
  /** A whole envelope, or, with `payloadId`, the header that the shared payload's bytes are appended to. */
  envelope: Uint8Array;
  payloadId?: bigint;
}

export interface ConversationRecord {
  id: Uint8Array;
  kind: "direct" | "group";
  title: string;
  createdAt: Date;
  members: { accountId: bigint; role: "member" | "admin"; joinedAt: Date }[];
}

export interface StoredEntry {
  seq: bigint;
  envelope: Uint8Array;
}

export interface Registration {
  id: string;
  username: string;
  email: string;
  signingKey: Uint8Array;
  deviceName: string;
  codeHash: Uint8Array;
  attempts: number;
  expiresAt: Date;
}

/** A recovery waiting for its emailed code (SPEC.md §5.10). */
export interface Recovery {
  id: string;
  accountId: bigint;
  signingKey: Uint8Array;
  deviceName: string;
  codeHash: Uint8Array;
}

/** Public prekeys a device uploads (SPEC.md §5.7): a signed prekey and/or one-time prekeys. */
export interface PrekeyUpload {
  signedPrekey?: { keyId: number; publicKey: Uint8Array; signature: Uint8Array };
  oneTimePrekeys: { keyId: number; publicKey: Uint8Array }[];
}

export interface KeyBundleRecord extends DeviceAddress {
  identityKey: Uint8Array;
  signedPrekey: { keyId: number; publicKey: Uint8Array; signature: Uint8Array };
  oneTimePrekey?: { keyId: number; publicKey: Uint8Array };
}

export interface SignedListRecord {
  version: number;
  list: Uint8Array;
  signature: Uint8Array;
}

export interface LinkRequestRecord {
  id: string;
  accountId: bigint;
  deviceId: number;
  signingKey: Uint8Array;
  name: string;
  /** A serialized KeysUpload. */
  prekeys: Uint8Array;
  approvedAt: Date | null;
  expiresAt: Date;
}

/** One blob on the media service (SPEC.md §5.9), complete or still being uploaded. */
export interface UploadRecord extends DeviceAddress {
  id: Uint8Array;
  length: bigint;
  offset: bigint;
  sha256: Uint8Array;
  completedAt: Date | null;
  expiresAt: Date;
}

/** Thrown when a unique constraint rejects a new account. */
export class AccountConflict extends Error {
  constructor(readonly field: "username" | "email") {
    super(`${field} already registered`);
  }
}

const deviceKey = (address: DeviceAddress) => `${address.accountId}:${address.deviceId}`;
const asBuffer = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

export class Store {
  constructor(readonly pool: pg.Pool) {}

  transaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    return transaction(this.pool, work);
  }

  // ---- Registration (HTTPS bootstrap API, SPEC.md §11) -------------------------

  async takenFields(username: string, email: string): Promise<{ username: boolean; email: boolean }> {
    const { rows } = await this.pool.query<{ username_taken: boolean; email_taken: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM accounts WHERE lower(username) = lower($1)) AS username_taken,
              EXISTS (SELECT 1 FROM accounts WHERE lower(email) = lower($2)) AS email_taken`,
      [username, email],
    );
    return { username: rows[0].username_taken, email: rows[0].email_taken };
  }

  async createRegistration(registration: Omit<Registration, "attempts">): Promise<void> {
    await this.pool.query(
      `INSERT INTO account_registrations (id, username, email, signing_key, device_name, code_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        registration.id,
        registration.username,
        registration.email,
        asBuffer(registration.signingKey),
        registration.deviceName,
        asBuffer(registration.codeHash),
        registration.expiresAt,
      ],
    );
  }

  async registration(id: string): Promise<Registration | null> {
    const { rows } = await this.pool.query(
      `SELECT id, username, email, signing_key, device_name, code_hash, attempts, expires_at
       FROM account_registrations WHERE id = $1`,
      [id],
    );
    const row = rows[0];
    return row
      ? {
          id: row.id,
          username: row.username,
          email: row.email,
          signingKey: row.signing_key,
          deviceName: row.device_name,
          codeHash: row.code_hash,
          attempts: row.attempts,
          expiresAt: row.expires_at,
        }
      : null;
  }

  async recordFailedAttempt(id: string): Promise<void> {
    await this.pool.query("UPDATE account_registrations SET attempts = attempts + 1 WHERE id = $1", [id]);
  }

  async deleteRegistration(id: string): Promise<void> {
    await this.pool.query("DELETE FROM account_registrations WHERE id = $1", [id]);
  }

  /** Creates the account and its first device (with its prekeys), and consumes the registration, atomically. */
  async completeRegistration(registration: Registration, prekeys?: PrekeyUpload): Promise<DeviceAddress> {
    try {
      return await this.transaction(async (client) => {
        const { rows } = await client.query<{ id: bigint }>("INSERT INTO accounts (username, email) VALUES ($1, $2) RETURNING id", [
          registration.username,
          registration.email,
        ]);
        const accountId = rows[0].id;
        await client.query("INSERT INTO devices (account_id, device_id, signing_key, name) VALUES ($1, 1, $2, $3)", [
          accountId,
          asBuffer(registration.signingKey),
          registration.deviceName,
        ]);
        if (prekeys) await this.installPrekeys(client, { accountId, deviceId: 1 }, prekeys);
        await client.query("DELETE FROM account_registrations WHERE id = $1", [registration.id]);
        return { accountId, deviceId: 1 };
      });
    } catch (error) {
      const { code, constraint } = error as { code?: string; constraint?: string };
      if (code === "23505") throw new AccountConflict(constraint === "accounts_email_key" ? "email" : "username");
      throw error;
    }
  }

  // ---- Recovery (SPEC.md §5.10) ----------------------------------------------------

  /** Records a recovery of the account with this email, unless it had `maxPerDay` in the last 24 hours. */
  async startRecovery(
    recovery: Omit<Recovery, "accountId"> & { email: string; expiresAt: Date },
    maxPerDay: number,
  ): Promise<{ outcome: "started"; username: string } | { outcome: "no-account" } | { outcome: "too-many"; retryAfterMs: number }> {
    return this.transaction(async (client) => {
      // Locked, so parallel requests are counted one at a time.
      const account = await client.query<{ id: bigint; username: string }>("SELECT id, username FROM accounts WHERE lower(email) = lower($1) FOR UPDATE", [recovery.email]);
      if (!account.rows[0]) return { outcome: "no-account" };
      const { id: accountId, username } = account.rows[0];
      const recent = await client.query<{ retry_ms: number }>(
        `SELECT extract(epoch FROM created_at + INTERVAL '1 day' - NOW())::float8 * 1000 AS retry_ms
         FROM account_recoveries WHERE account_id = $1 AND created_at > NOW() - INTERVAL '1 day' ORDER BY created_at DESC`,
        [accountId],
      );
      if (recent.rows.length >= maxPerDay) return { outcome: "too-many", retryAfterMs: Math.max(0, recent.rows[maxPerDay - 1].retry_ms) };
      await client.query(
        `INSERT INTO account_recoveries (id, account_id, signing_key, device_name, code_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [recovery.id, accountId, asBuffer(recovery.signingKey), recovery.deviceName, asBuffer(recovery.codeHash), recovery.expiresAt],
      );
      return { outcome: "started", username };
    });
  }

  /** Forgets a recovery whose code was never sent, so it doesn't count towards the day's limit. */
  async deleteRecovery(id: string): Promise<void> {
    await this.pool.query("DELETE FROM account_recoveries WHERE id = $1", [id]);
  }

  /**
   * Spends one attempt at a recovery's code. It's spent before the code is
   * compared, in one statement, so guesses sent in parallel can't get more
   * than `maxAttempts` between them.
   */
  async spendRecoveryAttempt(id: string, maxAttempts: number): Promise<Recovery | "unknown" | "expired" | "exhausted"> {
    const { rows } = await this.pool.query<{ account_id: bigint; signing_key: Buffer; device_name: string; code_hash: Buffer }>(
      `UPDATE account_recoveries SET attempts = attempts + 1
       WHERE id = $1 AND attempts < $2 AND expires_at > NOW()
       RETURNING account_id, signing_key, device_name, code_hash`,
      [id, maxAttempts],
    );
    const row = rows[0];
    if (row) return { id, accountId: row.account_id, signingKey: row.signing_key, deviceName: row.device_name, codeHash: row.code_hash };
    const refused = await this.pool.query<{ expired: boolean }>("SELECT expires_at <= NOW() AS expired FROM account_recoveries WHERE id = $1", [id]);
    return !refused.rows[0] ? "unknown" : refused.rows[0].expired ? "expired" : "exhausted";
  }

  /**
   * Hands the account to the recovering device: every device it had is
   * revoked, everything the old primary vouched for is dropped, and the new
   * device gets the next id, which makes it the primary. Null if the recovery
   * is gone (another one finished first).
   */
  async completeRecovery(recovery: Recovery, prekeys: PrekeyUpload): Promise<{ address: DeviceAddress; username: string; revoked: number[] } | null> {
    const { accountId } = recovery;
    return this.transaction(async (client) => {
      // Codes first, then the account: the order redeeming a link code locks them in.
      await client.query("DELETE FROM link_codes WHERE account_id = $1", [accountId]);
      await client.query("SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE", [accountId]);
      const pending = await client.query("SELECT 1 FROM account_recoveries WHERE id = $1", [recovery.id]);
      if (!pending.rowCount) return null;
      await client.query("DELETE FROM account_recoveries WHERE account_id = $1", [accountId]);
      await client.query("DELETE FROM device_link_requests WHERE account_id = $1", [accountId]);
      await client.query("DELETE FROM device_lists WHERE account_id = $1", [accountId]);
      const devices = await this.lockAllDevices(client, accountId);
      const revoked = devices.filter((device) => !device.revoked).map((device) => device.deviceId);
      await this.revokeDevices(client, accountId, revoked);
      const { rows } = await client.query<{ device_id: number; username: string }>(
        "UPDATE accounts SET next_device_id = next_device_id + 1 WHERE id = $1 RETURNING next_device_id - 1 AS device_id, username",
        [accountId],
      );
      const address = { accountId, deviceId: rows[0].device_id };
      await this.insertDevice(client, address, recovery.signingKey, recovery.deviceName);
      await this.installPrekeys(client, address, prekeys);
      return { address, username: rows[0].username, revoked };
    });
  }

  // ---- Devices and profiles --------------------------------------------------------

  /** The account's primary device (SPEC.md §5.7), or null if it has no devices. */
  async primaryDeviceId(accountId: bigint, client: pg.ClientBase = this.pool as unknown as pg.ClientBase): Promise<number | null> {
    const { rows } = await client.query<{ device_id: number | null }>("SELECT min(device_id) AS device_id FROM devices WHERE account_id = $1 AND revoked_at IS NULL", [accountId]);
    return rows[0].device_id;
  }

  /** The device's Ed25519 public key, or null if there's no such (unrevoked) device. */
  async signingKey(address: DeviceAddress): Promise<Uint8Array | null> {
    const { rows } = await this.pool.query<{ signing_key: Buffer }>(
      "SELECT signing_key FROM devices WHERE account_id = $1 AND device_id = $2 AND revoked_at IS NULL",
      [address.accountId, address.deviceId],
    );
    return rows[0]?.signing_key ?? null;
  }

  async devicesOf(accountIds: bigint[]): Promise<Map<bigint, DeviceRecord[]>> {
    const { rows } = await this.pool.query<{ account_id: bigint; device_id: number; signing_key: Buffer; name: string; created_at: Date }>(
      `SELECT account_id, device_id, signing_key, name, created_at FROM devices
       WHERE account_id = ANY($1::bigint[]) AND revoked_at IS NULL
       ORDER BY account_id, device_id`,
      [accountIds],
    );
    const result = new Map<bigint, DeviceRecord[]>();
    for (const row of rows) {
      const list = result.get(row.account_id) ?? [];
      list.push({ deviceId: row.device_id, signingKey: row.signing_key, name: row.name, createdAt: row.created_at });
      result.set(row.account_id, list);
    }
    return result;
  }

  async profiles(usernames: string[], accountIds: bigint[]): Promise<{ accountId: bigint; username: string }[]> {
    const { rows } = await this.pool.query<{ id: bigint; username: string }>(
      `SELECT id, username FROM accounts
       WHERE lower(username) = ANY(SELECT lower(name) FROM unnest($1::text[]) AS name) OR id = ANY($2::bigint[])
       ORDER BY id`,
      [usernames, accountIds],
    );
    return rows.map((row) => ({ accountId: row.id, username: row.username }));
  }

  async accountExists(accountId: bigint, client: pg.ClientBase = this.pool as unknown as pg.ClientBase): Promise<boolean> {
    const { rowCount } = await client.query("SELECT 1 FROM accounts WHERE id = $1", [accountId]);
    return rowCount === 1;
  }

  // ---- Conversations ----------------------------------------------------------------

  async conversationMembers(conversationId: Uint8Array, client: pg.ClientBase = this.pool as unknown as pg.ClientBase): Promise<bigint[] | null> {
    const { rows } = await client.query<{ account_id: bigint | null }>(
      `SELECT m.account_id FROM conversations c
       LEFT JOIN conversation_members m ON m.conversation_id = c.id
       WHERE c.id = $1`,
      [asBuffer(conversationId)],
    );
    if (rows.length === 0) return null;
    return rows.flatMap((row) => (row.account_id === null ? [] : [row.account_id]));
  }

  /** Of `candidates`, the accounts that share at least one conversation with `accountId`. */
  async sharedConversationAccounts(accountId: bigint, candidates: bigint[]): Promise<bigint[]> {
    const { rows } = await this.pool.query<{ account_id: bigint }>(
      `SELECT DISTINCT other.account_id FROM conversation_members mine
       JOIN conversation_members other ON other.conversation_id = mine.conversation_id
       WHERE mine.account_id = $1 AND other.account_id = ANY($2::bigint[]) AND other.account_id <> $1`,
      [accountId, candidates],
    );
    return rows.map((row) => row.account_id);
  }

  /** Creates a direct conversation and its two members if it doesn't exist yet. Safe to race. */
  async ensureDirectConversation(client: pg.ClientBase, conversationId: Uint8Array, a: bigint, b: bigint): Promise<void> {
    await client.query("INSERT INTO conversations (id, kind) VALUES ($1, 'direct') ON CONFLICT (id) DO NOTHING", [asBuffer(conversationId)]);
    await client.query(
      `INSERT INTO conversation_members (conversation_id, account_id)
       VALUES ($1, $2), ($1, $3) ON CONFLICT DO NOTHING`,
      [asBuffer(conversationId), a, b],
    );
  }

  /** Allocates the next conv_seq. Locks the conversation row, which serialises sends within it. */
  async nextConversationSeq(client: pg.ClientBase, conversationId: Uint8Array): Promise<bigint> {
    const { rows } = await client.query<{ seq: bigint }>(
      "UPDATE conversations SET next_seq = next_seq + 1 WHERE id = $1 RETURNING next_seq - 1 AS seq",
      [asBuffer(conversationId)],
    );
    return rows[0].seq;
  }

  /**
   * Current devices of the given accounts, row-locked in a fixed order
   * (account, device). Every transaction that touches device rows locks them in
   * this same order, so two concurrent sends can't deadlock.
   */
  async lockDevices(client: pg.ClientBase, accountIds: bigint[]): Promise<DeviceAddress[]> {
    const { rows } = await client.query<{ account_id: bigint; device_id: number }>(
      `SELECT account_id, device_id FROM devices
       WHERE account_id = ANY($1::bigint[]) AND revoked_at IS NULL
       ORDER BY account_id, device_id FOR UPDATE`,
      [accountIds],
    );
    return rows.map((row) => ({ accountId: row.account_id, deviceId: row.device_id }));
  }

  // ---- Sends and inboxes ------------------------------------------------------------

  async acceptedSend(
    client: pg.ClientBase,
    sender: DeviceAddress,
    msgId: Uint8Array,
  ): Promise<{ convSeq: bigint; serverTimeMs: bigint; conversationId: Uint8Array } | null> {
    const { rows } = await client.query<{ conv_seq: bigint; server_time_ms: bigint; conversation_id: Buffer }>(
      "SELECT conv_seq, server_time_ms, conversation_id FROM accepted_sends WHERE account_id = $1 AND device_id = $2 AND msg_id = $3",
      [sender.accountId, sender.deviceId, asBuffer(msgId)],
    );
    const row = rows[0];
    return row ? { convSeq: row.conv_seq, serverTimeMs: row.server_time_ms, conversationId: new Uint8Array(row.conversation_id) } : null;
  }

  async recordAcceptedSend(
    client: pg.ClientBase,
    sender: DeviceAddress,
    msgId: Uint8Array,
    conversationId: Uint8Array,
    convSeq: bigint,
    serverTimeMs: bigint,
    recipients: number,
  ): Promise<void> {
    await client.query(
      `INSERT INTO accepted_sends (account_id, device_id, msg_id, conversation_id, conv_seq, server_time_ms, recipients)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [sender.accountId, sender.deviceId, asBuffer(msgId), asBuffer(conversationId), convSeq, serverTimeMs, recipients],
    );
  }

  /**
   * Appends entries to device inboxes and returns where each one went. Each
   * device gets consecutive sequence numbers from its own counter, which is
   * bumped once per device by the number of entries it receives.
   */
  async appendToInboxes(client: pg.ClientBase, items: InboxItem[], ttlMs: number): Promise<(DeviceAddress & { seq: bigint })[]> {
    if (items.length === 0) return [];
    const counts = new Map<string, DeviceAddress & { n: number }>();
    for (const item of items) {
      const key = deviceKey(item);
      const entry = counts.get(key) ?? { accountId: item.accountId, deviceId: item.deviceId, n: 0 };
      entry.n++;
      counts.set(key, entry);
    }
    const devices = [...counts.values()].sort((a, b) => (a.accountId === b.accountId ? a.deviceId - b.deviceId : a.accountId < b.accountId ? -1 : 1));
    await client.query(
      `SELECT 1 FROM devices d
       JOIN unnest($1::bigint[], $2::int[]) AS t(account_id, device_id) ON d.account_id = t.account_id AND d.device_id = t.device_id
       ORDER BY d.account_id, d.device_id FOR UPDATE OF d`,
      [devices.map((d) => d.accountId), devices.map((d) => d.deviceId)],
    );
    const { rows } = await client.query<{ account_id: bigint; device_id: number; first_seq: bigint }>(
      `UPDATE devices d SET next_inbox_seq = d.next_inbox_seq + t.n
       FROM unnest($1::bigint[], $2::int[], $3::int[]) AS t(account_id, device_id, n)
       WHERE d.account_id = t.account_id AND d.device_id = t.device_id AND d.revoked_at IS NULL
       RETURNING d.account_id, d.device_id, d.next_inbox_seq - t.n AS first_seq`,
      [devices.map((d) => d.accountId), devices.map((d) => d.deviceId), devices.map((d) => d.n)],
    );
    const next = new Map(rows.map((row) => [deviceKey({ accountId: row.account_id, deviceId: row.device_id }), row.first_seq]));
    const placed: (InboxItem & { seq: bigint })[] = [];
    for (const item of items) {
      const key = deviceKey(item);
      const seq = next.get(key);
      if (seq === undefined) continue; // device revoked meanwhile
      next.set(key, seq + 1n);
      placed.push({ ...item, seq });
    }
    await client.query(
      `INSERT INTO inbox_entries (account_id, device_id, seq, envelope, payload_id, expires_at)
       SELECT a, d, s, e, p, NOW() + make_interval(secs => $6::double precision)
       FROM unnest($1::bigint[], $2::int[], $3::bigint[], $4::bytea[], $5::bigint[]) AS t(a, d, s, e, p)`,
      [
        placed.map((p) => p.accountId),
        placed.map((p) => p.deviceId),
        placed.map((p) => p.seq),
        placed.map((p) => asBuffer(p.envelope)),
        placed.map((p) => p.payloadId ?? null),
        ttlMs / 1000,
      ],
    );
    return placed.map(({ accountId, deviceId, seq }) => ({ accountId, deviceId, seq }));
  }

  async inboxBacklog(address: DeviceAddress): Promise<bigint> {
    const { rows } = await this.pool.query<{ count: bigint }>(
      "SELECT count(*) AS count FROM inbox_entries WHERE account_id = $1 AND device_id = $2",
      [address.accountId, address.deviceId],
    );
    return rows[0].count;
  }

  /**
   * The next entries of a device's inbox. An entry with a shared payload comes
   * back as header + payload bytes: protobuf messages can be concatenated, so
   * that's already a complete Envelope (SPEC.md §5.6).
   */
  async inboxAfter(address: DeviceAddress, afterSeq: bigint, limit: number): Promise<StoredEntry[]> {
    const { rows } = await this.pool.query<{ seq: bigint; envelope: Buffer; body: Buffer | null }>(
      `SELECT e.seq, e.envelope, p.body FROM inbox_entries e
       LEFT JOIN message_payloads p ON p.id = e.payload_id
       WHERE e.account_id = $1 AND e.device_id = $2 AND e.seq > $3
       ORDER BY e.seq LIMIT $4`,
      [address.accountId, address.deviceId, afterSeq, limit],
    );
    return rows.map((row) => ({ seq: row.seq, envelope: row.body ? Buffer.concat([row.envelope, row.body]) : row.envelope }));
  }

  /** Stores a body shared by many inbox entries (SPEC.md §5.6). */
  async storePayload(client: pg.ClientBase, body: Uint8Array): Promise<bigint> {
    const { rows } = await client.query<{ id: bigint }>("INSERT INTO message_payloads (body) VALUES ($1) RETURNING id", [asBuffer(body)]);
    return rows[0].id;
  }

  /** Deletes everything up to and including `upToSeq` from a device's inbox. */
  async acknowledge(address: DeviceAddress, upToSeq: bigint): Promise<number> {
    const { rowCount } = await this.pool.query("DELETE FROM inbox_entries WHERE account_id = $1 AND device_id = $2 AND seq <= $3", [
      address.accountId,
      address.deviceId,
      upToSeq,
    ]);
    return rowCount ?? 0;
  }

  // ---- Groups (SPEC.md §5.6) ------------------------------------------------------------

  async conversation(conversationId: Uint8Array, client: pg.ClientBase = this.pool as unknown as pg.ClientBase): Promise<ConversationRecord | null> {
    return (await this.conversations([conversationId], client))[0] ?? null;
  }

  /** Conversations by id, or (with `ids` empty) every conversation `memberOf` belongs to. */
  async conversations(ids: Uint8Array[], client: pg.ClientBase = this.pool as unknown as pg.ClientBase, memberOf?: bigint): Promise<ConversationRecord[]> {
    const { rows } = await client.query<{
      id: Buffer;
      kind: "direct" | "group";
      title: string | null;
      created_at: Date;
      account_id: bigint | null;
      role: "member" | "admin" | null;
      joined_at: Date | null;
    }>(
      `SELECT c.id, c.kind, c.title, c.created_at, m.account_id, m.role, m.joined_at
       FROM conversations c
       LEFT JOIN conversation_members m ON m.conversation_id = c.id
       WHERE ($1::bytea[] IS NULL OR c.id = ANY($1::bytea[]))
         AND ($2::bigint IS NULL OR c.id IN (SELECT conversation_id FROM conversation_members WHERE account_id = $2))
       ORDER BY c.created_at, c.id, m.joined_at, m.account_id`,
      [ids.length ? ids.map(asBuffer) : null, memberOf ?? null],
    );
    const byId = new Map<string, ConversationRecord>();
    for (const row of rows) {
      const key = row.id.toString("hex");
      let record = byId.get(key);
      if (!record) {
        record = { id: row.id, kind: row.kind, title: row.title ?? "", createdAt: row.created_at, members: [] };
        byId.set(key, record);
      }
      if (row.account_id !== null) record.members.push({ accountId: row.account_id, role: row.role!, joinedAt: row.joined_at! });
    }
    return [...byId.values()];
  }

  /** Locks the conversation row: membership changes in one conversation happen one at a time. */
  async lockConversation(client: pg.ClientBase, conversationId: Uint8Array): Promise<void> {
    await client.query("SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE", [asBuffer(conversationId)]);
  }

  async createGroup(client: pg.ClientBase, conversationId: Uint8Array, title: string): Promise<void> {
    await client.query("INSERT INTO conversations (id, kind, title) VALUES ($1, 'group', $2)", [asBuffer(conversationId), title]);
  }

  async addMembers(client: pg.ClientBase, conversationId: Uint8Array, accountIds: bigint[], role: "member" | "admin"): Promise<void> {
    await client.query(
      `INSERT INTO conversation_members (conversation_id, account_id, role)
       SELECT $1, account_id, $3 FROM unnest($2::bigint[]) AS account_id
       ON CONFLICT DO NOTHING`,
      [asBuffer(conversationId), accountIds, role],
    );
  }

  async removeMembers(client: pg.ClientBase, conversationId: Uint8Array, accountIds: bigint[]): Promise<void> {
    await client.query("DELETE FROM conversation_members WHERE conversation_id = $1 AND account_id = ANY($2::bigint[])", [asBuffer(conversationId), accountIds]);
  }

  async setRole(client: pg.ClientBase, conversationId: Uint8Array, accountIds: bigint[], role: "member" | "admin"): Promise<void> {
    await client.query("UPDATE conversation_members SET role = $3 WHERE conversation_id = $1 AND account_id = ANY($2::bigint[])", [
      asBuffer(conversationId),
      accountIds,
      role,
    ]);
  }

  async setTitle(client: pg.ClientBase, conversationId: Uint8Array, title: string): Promise<void> {
    await client.query("UPDATE conversations SET title = $2 WHERE id = $1", [asBuffer(conversationId), title]);
  }

  /** Of `accountIds`, those that exist. */
  async existingAccounts(accountIds: bigint[]): Promise<bigint[]> {
    const { rows } = await this.pool.query<{ id: bigint }>("SELECT id FROM accounts WHERE id = ANY($1::bigint[])", [accountIds]);
    return rows.map((row) => row.id);
  }

  // ---- Group receipts (SPEC.md §5.6) -----------------------------------------------------

  /** Records that `reader` has (and, with `read`, has read) these messages. Idempotent. */
  async recordGroupReceipts(conversationId: Uint8Array, senderAccount: bigint, msgIds: Uint8Array[], reader: bigint, read: boolean): Promise<void> {
    await this.pool.query(
      `INSERT INTO group_receipts (conversation_id, sender_account, msg_id, reader_account, delivered_at, read_at)
       SELECT $1, $2, msg_id, $4, NOW(), CASE WHEN $5 THEN NOW() END FROM unnest($3::bytea[]) AS msg_id
       ON CONFLICT (sender_account, msg_id, reader_account) DO UPDATE
         SET read_at = COALESCE(group_receipts.read_at, EXCLUDED.read_at)`,
      [asBuffer(conversationId), senderAccount, msgIds.map(asBuffer), reader, read],
    );
  }

  /** Per message: recipients when sent, and how many have it and have read it. */
  async receiptCounts(senderAccount: bigint, msgIds: Uint8Array[]): Promise<{ msgId: Uint8Array; recipients: number; delivered: number; read: number }[]> {
    const { rows } = await this.pool.query<{ msg_id: Buffer; recipients: number | null; delivered: number; read: number }>(
      `SELECT ids.msg_id,
              (SELECT recipients FROM accepted_sends s WHERE s.account_id = $1 AND s.msg_id = ids.msg_id LIMIT 1) AS recipients,
              count(r.reader_account)::int AS delivered,
              count(r.read_at)::int AS read
       FROM unnest($2::bytea[]) AS ids(msg_id)
       LEFT JOIN group_receipts r ON r.sender_account = $1 AND r.msg_id = ids.msg_id
       GROUP BY ids.msg_id`,
      [senderAccount, msgIds.map(asBuffer)],
    );
    return rows.map((row) => ({ msgId: row.msg_id, recipients: row.recipients ?? row.delivered, delivered: row.delivered, read: row.read }));
  }

  /** The original sender's view of one group message, or null if `senderAccount` didn't send it. */
  async receiptDetail(
    senderAccount: bigint,
    conversationId: Uint8Array,
    msgId: Uint8Array,
  ): Promise<{ recipients: number; members: { accountId: bigint; deliveredAt: Date; readAt: Date | null }[] } | null> {
    const sent = await this.pool.query<{ recipients: number | null }>(
      "SELECT recipients FROM accepted_sends WHERE account_id = $1 AND msg_id = $2 AND conversation_id = $3 LIMIT 1",
      [senderAccount, asBuffer(msgId), asBuffer(conversationId)],
    );
    if (!sent.rows[0]) return null;
    const { rows } = await this.pool.query<{ reader_account: bigint; delivered_at: Date; read_at: Date | null }>(
      "SELECT reader_account, delivered_at, read_at FROM group_receipts WHERE sender_account = $1 AND msg_id = $2 ORDER BY delivered_at, reader_account",
      [senderAccount, asBuffer(msgId)],
    );
    return {
      recipients: sent.rows[0].recipients ?? rows.length,
      members: rows.map((row) => ({ accountId: row.reader_account, deliveredAt: row.delivered_at, readAt: row.read_at })),
    };
  }

  // ---- Prekeys (SPEC.md §5.7) --------------------------------------------------------------

  /** Replaces the signed prekey (if given) and adds one-time prekeys (key ids already present are kept as they are). */
  async installPrekeys(client: pg.ClientBase, address: DeviceAddress, upload: PrekeyUpload): Promise<void> {
    const { signedPrekey, oneTimePrekeys } = upload;
    if (signedPrekey) {
      await client.query(
        `INSERT INTO signed_prekeys (account_id, device_id, key_id, public_key, signature) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (account_id, device_id) DO UPDATE
           SET key_id = EXCLUDED.key_id, public_key = EXCLUDED.public_key, signature = EXCLUDED.signature, created_at = NOW()`,
        [address.accountId, address.deviceId, signedPrekey.keyId, asBuffer(signedPrekey.publicKey), asBuffer(signedPrekey.signature)],
      );
    }
    if (oneTimePrekeys.length) {
      await client.query(
        `INSERT INTO one_time_prekeys (account_id, device_id, key_id, public_key)
         SELECT $1, $2, key_id, public_key FROM unnest($3::int[], $4::bytea[]) AS t(key_id, public_key)
         ON CONFLICT DO NOTHING`,
        [address.accountId, address.deviceId, oneTimePrekeys.map((key) => key.keyId), oneTimePrekeys.map((key) => asBuffer(key.publicKey))],
      );
    }
  }

  async keyStatus(address: DeviceAddress, client: pg.ClientBase = this.pool as unknown as pg.ClientBase): Promise<{ oneTimePrekeys: number; signedPrekeyId: number }> {
    const { rows } = await client.query<{ n: number; spk: number | null }>(
      `SELECT (SELECT count(*)::int FROM one_time_prekeys WHERE account_id = $1 AND device_id = $2) AS n,
              (SELECT key_id FROM signed_prekeys WHERE account_id = $1 AND device_id = $2) AS spk`,
      [address.accountId, address.deviceId],
    );
    return { oneTimePrekeys: rows[0].n, signedPrekeyId: rows[0].spk ?? 0 };
  }

  /**
   * Key bundles for starting sessions, each with one one-time prekey taken
   * (deleted) if the device has any left. Devices that are revoked or have no
   * signed prekey are left out.
   */
  async takeKeyBundles(addresses: DeviceAddress[]): Promise<KeyBundleRecord[]> {
    const accounts = addresses.map((a) => a.accountId);
    const devices = addresses.map((a) => a.deviceId);
    return this.transaction(async (client) => {
      const bundles = await client.query<{ account_id: bigint; device_id: number; signing_key: Buffer; key_id: number; public_key: Buffer; signature: Buffer }>(
        `SELECT d.account_id, d.device_id, d.signing_key, s.key_id, s.public_key, s.signature
         FROM unnest($1::bigint[], $2::int[]) AS t(account_id, device_id)
         JOIN devices d ON d.account_id = t.account_id AND d.device_id = t.device_id AND d.revoked_at IS NULL
         JOIN signed_prekeys s ON s.account_id = d.account_id AND s.device_id = d.device_id
         ORDER BY d.account_id, d.device_id`,
        [accounts, devices],
      );
      // One one-time prekey per device. SKIP LOCKED: two senders fetching the
      // same device at once get different keys instead of waiting on each other.
      const taken = await client.query<{ account_id: bigint; device_id: number; key_id: number; public_key: Buffer }>(
        `WITH pick AS (
           SELECT k.account_id, k.device_id, k.key_id
           FROM unnest($1::bigint[], $2::int[]) AS t(account_id, device_id)
           CROSS JOIN LATERAL (
             SELECT o.account_id, o.device_id, o.key_id FROM one_time_prekeys o
             WHERE o.account_id = t.account_id AND o.device_id = t.device_id
             ORDER BY o.key_id LIMIT 1 FOR UPDATE SKIP LOCKED
           ) k
         )
         DELETE FROM one_time_prekeys o USING pick
         WHERE o.account_id = pick.account_id AND o.device_id = pick.device_id AND o.key_id = pick.key_id
         RETURNING o.account_id, o.device_id, o.key_id, o.public_key`,
        [accounts, devices],
      );
      const oneTime = new Map(taken.rows.map((row) => [deviceKey({ accountId: row.account_id, deviceId: row.device_id }), { keyId: row.key_id, publicKey: row.public_key }]));
      return bundles.rows.map((row) => ({
        accountId: row.account_id,
        deviceId: row.device_id,
        identityKey: row.signing_key,
        signedPrekey: { keyId: row.key_id, publicKey: row.public_key, signature: row.signature },
        oneTimePrekey: oneTime.get(deviceKey({ accountId: row.account_id, deviceId: row.device_id })),
      }));
    });
  }

  // ---- Signed device lists and linking (SPEC.md §5.7, §5.8) -------------------------------

  async deviceLists(accountIds: bigint[]): Promise<Map<bigint, SignedListRecord>> {
    const { rows } = await this.pool.query<{ account_id: bigint; version: number; list: Buffer; signature: Buffer }>(
      "SELECT account_id, version, list, signature FROM device_lists WHERE account_id = ANY($1::bigint[])",
      [accountIds],
    );
    return new Map(rows.map((row) => [row.account_id, { version: row.version, list: row.list, signature: row.signature }]));
  }

  /** Every device the account ever had, revoked ones included, row-locked in (account, device) order. */
  async lockAllDevices(client: pg.ClientBase, accountId: bigint): Promise<{ deviceId: number; signingKey: Uint8Array; revoked: boolean }[]> {
    const { rows } = await client.query<{ device_id: number; signing_key: Buffer; revoked: boolean }>(
      "SELECT device_id, signing_key, revoked_at IS NOT NULL AS revoked FROM devices WHERE account_id = $1 ORDER BY device_id FOR UPDATE",
      [accountId],
    );
    return rows.map((row) => ({ deviceId: row.device_id, signingKey: row.signing_key, revoked: row.revoked }));
  }

  /** The current list, locked so publishes for one account happen one at a time. */
  async lockDeviceList(client: pg.ClientBase, accountId: bigint): Promise<SignedListRecord | null> {
    await client.query("SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE", [accountId]);
    const { rows } = await client.query<{ version: number; list: Buffer; signature: Buffer }>(
      "SELECT version, list, signature FROM device_lists WHERE account_id = $1",
      [accountId],
    );
    return rows[0] ? { version: rows[0].version, list: rows[0].list, signature: rows[0].signature } : null;
  }

  async saveDeviceList(client: pg.ClientBase, accountId: bigint, record: SignedListRecord): Promise<void> {
    await client.query(
      `INSERT INTO device_lists (account_id, version, list, signature) VALUES ($1, $2, $3, $4)
       ON CONFLICT (account_id) DO UPDATE SET version = EXCLUDED.version, list = EXCLUDED.list, signature = EXCLUDED.signature, published_at = NOW()`,
      [accountId, record.version, asBuffer(record.list), asBuffer(record.signature)],
    );
  }

  async deviceListVersion(accountId: bigint): Promise<number> {
    const { rows } = await this.pool.query<{ version: number }>("SELECT version FROM device_lists WHERE account_id = $1", [accountId]);
    return rows[0]?.version ?? 0;
  }

  async insertDevice(client: pg.ClientBase, address: DeviceAddress, signingKey: Uint8Array, name: string): Promise<void> {
    await client.query("INSERT INTO devices (account_id, device_id, signing_key, name) VALUES ($1, $2, $3, $4)", [
      address.accountId,
      address.deviceId,
      asBuffer(signingKey),
      name,
    ]);
  }

  /** Revokes devices: they can't authenticate, and their inboxes and prekeys are deleted. */
  async revokeDevices(client: pg.ClientBase, accountId: bigint, deviceIds: number[]): Promise<void> {
    if (deviceIds.length === 0) return;
    await client.query("UPDATE devices SET revoked_at = NOW() WHERE account_id = $1 AND device_id = ANY($2::int[]) AND revoked_at IS NULL", [accountId, deviceIds]);
    await client.query("DELETE FROM inbox_entries WHERE account_id = $1 AND device_id = ANY($2::int[])", [accountId, deviceIds]);
    await client.query("DELETE FROM signed_prekeys WHERE account_id = $1 AND device_id = ANY($2::int[])", [accountId, deviceIds]);
    await client.query("DELETE FROM one_time_prekeys WHERE account_id = $1 AND device_id = ANY($2::int[])", [accountId, deviceIds]);
  }

  async createLinkCode(accountId: bigint, codeHash: Uint8Array, expiresAt: Date): Promise<void> {
    await this.pool.query("INSERT INTO link_codes (code_hash, account_id, expires_at) VALUES ($1, $2, $3)", [asBuffer(codeHash), accountId, expiresAt]);
  }

  /** The account's backup key. `fresh` becomes it if there's none yet; two devices asking at once get the same one. */
  async backupKey(accountId: bigint, fresh: Uint8Array): Promise<Uint8Array> {
    await this.pool.query("INSERT INTO backup_keys (account_id, key) VALUES ($1, $2) ON CONFLICT (account_id) DO NOTHING", [accountId, asBuffer(fresh)]);
    const { rows } = await this.pool.query<{ key: Buffer }>("SELECT key FROM backup_keys WHERE account_id = $1", [accountId]);
    return rows[0].key;
  }

  /** Consumes a link code: the account it belongs to, or null if it's unknown or expired. */
  async redeemLinkCode(client: pg.ClientBase, codeHash: Uint8Array): Promise<bigint | null> {
    const { rows } = await client.query<{ account_id: bigint; valid: boolean }>(
      "DELETE FROM link_codes WHERE code_hash = $1 RETURNING account_id, expires_at > NOW() AS valid",
      [asBuffer(codeHash)],
    );
    return rows[0]?.valid ? rows[0].account_id : null;
  }

  /** Records a link request, reserving the next device id. Returns that id. */
  async createLinkRequest(client: pg.ClientBase, request: Omit<LinkRequestRecord, "deviceId" | "approvedAt">): Promise<number> {
    const { rows } = await client.query<{ device_id: number }>(
      "UPDATE accounts SET next_device_id = next_device_id + 1 WHERE id = $1 RETURNING next_device_id - 1 AS device_id",
      [request.accountId],
    );
    const deviceId = rows[0].device_id;
    await client.query(
      `INSERT INTO device_link_requests (id, account_id, device_id, signing_key, name, prekeys, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [request.id, request.accountId, deviceId, asBuffer(request.signingKey), request.name, asBuffer(request.prekeys), request.expiresAt],
    );
    return deviceId;
  }

  async linkRequest(id: string, client: pg.ClientBase = this.pool as unknown as pg.ClientBase, lock = false): Promise<LinkRequestRecord | null> {
    const { rows } = await client.query<{
      id: string;
      account_id: bigint;
      device_id: number;
      signing_key: Buffer;
      name: string;
      prekeys: Buffer;
      approved_at: Date | null;
      expires_at: Date;
    }>(
      `SELECT id, account_id, device_id, signing_key, name, prekeys, approved_at, expires_at FROM device_link_requests WHERE id = $1${lock ? " FOR UPDATE" : ""}`,
      [id],
    );
    const row = rows[0];
    return row
      ? {
          id: row.id,
          accountId: row.account_id,
          deviceId: row.device_id,
          signingKey: row.signing_key,
          name: row.name,
          prekeys: row.prekeys,
          approvedAt: row.approved_at,
          expiresAt: row.expires_at,
        }
      : null;
  }

  async markLinkApproved(client: pg.ClientBase, id: string): Promise<void> {
    await client.query("UPDATE device_link_requests SET approved_at = NOW() WHERE id = $1", [id]);
  }

  async username(accountId: bigint): Promise<string | null> {
    const { rows } = await this.pool.query<{ username: string }>("SELECT username FROM accounts WHERE id = $1", [accountId]);
    return rows[0]?.username ?? null;
  }

  // ---- Presence ---------------------------------------------------------------------

  async setLastSeen(accountId: bigint, at: Date): Promise<void> {
    await this.pool.query("UPDATE accounts SET last_seen_at = $2 WHERE id = $1", [accountId, at]);
  }

  async lastSeen(accountIds: bigint[]): Promise<Map<bigint, Date | null>> {
    const { rows } = await this.pool.query<{ id: bigint; last_seen_at: Date | null }>("SELECT id, last_seen_at FROM accounts WHERE id = ANY($1::bigint[])", [accountIds]);
    return new Map(rows.map((row) => [row.id, row.last_seen_at]));
  }

  // ---- Maintenance ------------------------------------------------------------------

  /** Removes expired inbox entries, old idempotency records, and stale registrations. */
  // ---- Media (SPEC.md §5.9) -----------------------------------------------------------

  /** Starts an upload, unless the device already has `maxInProgress` unfinished ones. */
  async createUpload(upload: Omit<UploadRecord, "offset" | "completedAt">, maxInProgress: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `INSERT INTO media_uploads (id, account_id, device_id, length, sha256, expires_at)
       SELECT $1, $2, $3, $4, $5, $6
       WHERE (SELECT count(*) FROM media_uploads
              WHERE account_id = $2 AND device_id = $3 AND completed_at IS NULL AND expires_at > NOW()) < $7`,
      [Buffer.from(upload.id), upload.accountId.toString(), upload.deviceId, upload.length.toString(), Buffer.from(upload.sha256), upload.expiresAt, maxInProgress],
    );
    return rowCount === 1;
  }

  /** Disk space spoken for: every blob, unfinished ones at their full length, until maintenance deletes them. */
  async storedMediaBytes(): Promise<bigint> {
    const { rows } = await this.pool.query<{ total: string }>("SELECT coalesce(sum(length), 0)::text AS total FROM media_uploads");
    return BigInt(rows[0].total);
  }

  /** An upload that hasn't expired, or null. */
  async upload(id: Uint8Array): Promise<UploadRecord | null> {
    const { rows } = await this.pool.query<{
      account_id: bigint;
      device_id: number;
      length: bigint;
      upload_offset: bigint;
      sha256: Buffer;
      completed_at: Date | null;
      expires_at: Date;
    }>("SELECT account_id, device_id, length, upload_offset, sha256, completed_at, expires_at FROM media_uploads WHERE id = $1 AND expires_at > NOW()", [Buffer.from(id)]);
    const row = rows[0];
    if (!row) return null;
    return {
      id,
      accountId: BigInt(row.account_id),
      deviceId: row.device_id,
      length: BigInt(row.length),
      offset: BigInt(row.upload_offset),
      sha256: row.sha256,
      completedAt: row.completed_at,
      expiresAt: row.expires_at,
    };
  }

  /**
   * Records that the bytes up to `to` are stored. Only moves forward from
   * `from`, so two writers can't both think they extended the same upload.
   */
  async advanceUpload(id: Uint8Array, from: bigint, to: bigint): Promise<boolean> {
    const { rowCount } = await this.pool.query("UPDATE media_uploads SET upload_offset = $3 WHERE id = $1 AND upload_offset = $2 AND completed_at IS NULL", [
      Buffer.from(id),
      from.toString(),
      to.toString(),
    ]);
    return rowCount === 1;
  }

  async completeUpload(id: Uint8Array, expiresAt: Date): Promise<void> {
    await this.pool.query("UPDATE media_uploads SET completed_at = NOW(), expires_at = $2 WHERE id = $1", [Buffer.from(id), expiresAt]);
  }

  async deleteUpload(id: Uint8Array): Promise<void> {
    await this.pool.query("DELETE FROM media_uploads WHERE id = $1", [Buffer.from(id)]);
  }

  /** Deletes expired uploads and blobs, returning them so their files can be removed too. */
  async expireMedia(): Promise<{ id: Uint8Array; completed: boolean }[]> {
    const { rows } = await this.pool.query<{ id: Buffer; completed: boolean }>(
      "DELETE FROM media_uploads WHERE expires_at < NOW() RETURNING id, completed_at IS NOT NULL AS completed",
    );
    return rows.map((row) => ({ id: row.id, completed: row.completed }));
  }

  async expire(
    acceptedSendRetentionMs: number,
    groupReceiptRetentionMs: number,
  ): Promise<{ inbox: number; sends: number; registrations: number; payloads: number; receipts: number }> {
    const inbox = await this.pool.query("DELETE FROM inbox_entries WHERE expires_at < NOW()");
    const sends = await this.pool.query("DELETE FROM accepted_sends WHERE accepted_at < NOW() - make_interval(secs => $1::double precision)", [
      acceptedSendRetentionMs / 1000,
    ]);
    const registrations = await this.pool.query("DELETE FROM account_registrations WHERE expires_at < NOW()");
    await this.pool.query("DELETE FROM account_recoveries WHERE created_at < NOW() - INTERVAL '1 day'"); // kept a day: they're counted
    await this.pool.query("DELETE FROM link_codes WHERE expires_at < NOW()");
    await this.pool.query("DELETE FROM device_link_requests WHERE expires_at < NOW()");
    // Payloads no inbox entry refers to any more. The minute's grace keeps this
    // clear of a payload whose entries are still being written.
    const payloads = await this.pool.query(
      `DELETE FROM message_payloads p
       WHERE p.created_at < NOW() - INTERVAL '1 minute'
         AND NOT EXISTS (SELECT 1 FROM inbox_entries e WHERE e.payload_id = p.id)`,
    );
    const receipts = await this.pool.query("DELETE FROM group_receipts WHERE delivered_at < NOW() - make_interval(secs => $1::double precision)", [
      groupReceiptRetentionMs / 1000,
    ]);
    return {
      inbox: inbox.rowCount ?? 0,
      sends: sends.rowCount ?? 0,
      registrations: registrations.rowCount ?? 0,
      payloads: payloads.rowCount ?? 0,
      receipts: receipts.rowCount ?? 0,
    };
  }
}
