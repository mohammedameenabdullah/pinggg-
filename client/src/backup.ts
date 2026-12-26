/**
 * Encrypted chat backups (SPEC.md §5.11): how history survives reinstalling the
 * app. A backup file can sit anywhere, such as a phone's shared storage or a
 * cloud drive, because the key that opens it isn't there: the server keeps the
 * key and never sees the file. After a reinstall, signing in again proves the
 * account, and only then does the server hand over the key.
 *
 * A backup holds messages, never the device's own keys or sessions. Restoring
 * those would rewind the Double Ratchet and use the same message keys twice, so
 * a reinstalled app is a new device that reads its old history.
 *
 *   magic "NCPBACK1" (8) | account id (u64) | created, ms (u64) | salt (32) | AES-256-GCM(gzip(JSON))
 *
 * The first four fields are the associated data. The key for each file is
 * HKDF-SHA256(backup key, salt), so a fixed nonce is never used twice with one key.
 */
import { gcm } from "@noble/ciphers/aes.js";
import { hkdfSha256 } from "./crypto/primitives.js";
import { compareSeq, lastSeq, type ClientState, type ConversationState, type StoredMessage } from "./store.js";

const MAGIC = new TextEncoder().encode("NCPBACK1");
const SALT_BYTES = 32;
const HEADER_BYTES = MAGIC.length + 8 + 8 + SALT_BYTES;
const NONCE = new Uint8Array(12);

export type BackupErrorCode = "NOT_A_BACKUP" | "OTHER_ACCOUNT" | "DAMAGED_BACKUP";

export class BackupError extends Error {
  constructor(
    message: string,
    readonly code: BackupErrorCode,
  ) {
    super(message);
    this.name = "BackupError";
  }
}

/** What a backup holds. */
export type History = Pick<ClientState, "conversations" | "profiles">;

export interface BackupInfo {
  accountId: bigint;
  createdMs: number;
}

/** Whose backup this is and when it was made, readable without the key. Null if it isn't a backup. */
export function backupInfo(file: Uint8Array): BackupInfo | null {
  if (file.length <= HEADER_BYTES || !MAGIC.every((byte, i) => file[i] === byte)) return null;
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  return { accountId: view.getBigUint64(MAGIC.length), createdMs: Number(view.getBigUint64(MAGIC.length + 8)) };
}

const fileKey = (backupKey: Uint8Array, salt: Uint8Array) => hkdfSha256(backupKey, salt, "ncp/2 backup", 32);

async function through(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(stream as ReadableWritablePair<Uint8Array, Uint8Array>)).arrayBuffer());
}

export async function sealBackup(backupKey: Uint8Array, accountId: bigint, history: History, createdMs = Date.now()): Promise<Uint8Array> {
  const header = new Uint8Array(HEADER_BYTES);
  const view = new DataView(header.buffer);
  header.set(MAGIC);
  view.setBigUint64(MAGIC.length, accountId);
  view.setBigUint64(MAGIC.length + 8, BigInt(createdMs));
  const salt = header.subarray(HEADER_BYTES - SALT_BYTES);
  crypto.getRandomValues(salt);
  const plaintext = await through(new TextEncoder().encode(JSON.stringify({ conversations: history.conversations, profiles: history.profiles })), new CompressionStream("gzip"));
  const sealed = gcm(fileKey(backupKey, salt), NONCE, header).encrypt(plaintext);
  const file = new Uint8Array(header.length + sealed.length);
  file.set(header);
  file.set(sealed, header.length);
  return file;
}

export async function openBackup(backupKey: Uint8Array, accountId: bigint, file: Uint8Array): Promise<History> {
  const info = backupInfo(file);
  if (!info) throw new BackupError("that file isn't a chat backup", "NOT_A_BACKUP");
  if (info.accountId !== accountId) throw new BackupError(`the backup belongs to account ${info.accountId}`, "OTHER_ACCOUNT");
  const header = file.subarray(0, HEADER_BYTES);
  try {
    const plaintext = gcm(fileKey(backupKey, header.subarray(HEADER_BYTES - SALT_BYTES)), NONCE, header).decrypt(file.subarray(HEADER_BYTES));
    return JSON.parse(new TextDecoder().decode(await through(plaintext, new DecompressionStream("gzip")))) as History;
  } catch (error) {
    throw new BackupError(`the backup doesn't open: ${(error as Error).message}`, "DAMAGED_BACKUP");
  }
}

const identityOf = (message: StoredMessage) => `${message.senderAccount}/${message.msgId}`;

/**
 * Adds a backup's messages to `state`, leaving out those already there. What
 * the server says about a conversation (title, members) wins over the backup.
 * `current` tells whether this account is still in a group.
 */
export function mergeHistory(state: Pick<ClientState, "conversations" | "profiles">, history: History, current: (conversationId: string) => boolean): number {
  let added = 0;
  for (const [id, saved] of Object.entries(history.conversations)) {
    const conversation: ConversationState = (state.conversations[id] ??= { ...saved, messages: [], ...(saved.kind === "group" && !current(id) ? { left: true } : {}) });
    const known = new Set(conversation.messages.map(identityOf));
    const restored = saved.messages.filter((message) => !known.has(identityOf(message)));
    if (!restored.length) continue;
    const last = lastSeq(saved.messages);
    for (const message of restored) {
      // It was still waiting to be sent, on a device that no longer exists: nothing will send it now.
      if (message.status === "pending") Object.assign(message, { status: "failed", afterSeq: last });
      if (message.attachment) {
        delete message.attachment.downloaded; // the file itself isn't in the backup
        delete message.attachment.uploaded;
      }
    }
    conversation.messages = [...conversation.messages, ...restored].sort(compareSeq);
    added += restored.length;
  }
  for (const [account, name] of Object.entries(history.profiles)) state.profiles[account] ??= name;
  return added;
}
