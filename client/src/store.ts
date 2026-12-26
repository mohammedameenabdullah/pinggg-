/**
 * The client's local state. The server is a relay, not an archive: it deletes a
 * message once every device has acknowledged it, so a device's history lives
 * here.
 *
 * Everything is plain JSON (bigints as decimal strings, bytes as hex) so any
 * store can persist it. The client calls save() at its durability points, most
 * importantly before acknowledging deliveries: an entry is only acknowledged
 * once it's safely stored (SPEC.md §5.3).
 */

import { emptyCryptoState, type CryptoState } from "./e2ee.js";

/** Timeline order: by the server's sequence, then what only this device has seen, then what's still being sent. */
export const compareSeq = (a: StoredMessage, b: StoredMessage): number => {
  const [x, y] = [a.convSeq ?? a.afterSeq, b.convSeq ?? b.afterSeq];
  if (x === undefined || y === undefined) return x === undefined ? (y === undefined ? a.time - b.time : 1) : -1;
  if (x !== y) return BigInt(x) < BigInt(y) ? -1 : 1;
  if (a.convSeq === undefined && b.convSeq === undefined) return a.time - b.time;
  return a.convSeq === undefined ? 1 : b.convSeq === undefined ? -1 : 0;
};

/** The newest sequence number here: where something without its own belongs, once it's clear it won't get one. */
export const lastSeq = (messages: StoredMessage[]): string => messages.filter((message) => message.convSeq !== undefined).at(-1)?.convSeq ?? "0";

export type OutgoingStatus = "pending" | "sent" | "delivered" | "read" | "failed";

export interface StoredMessage {
  /** Hex msg_id, unique per sending device. */
  msgId: string;
  conversationId: string;
  senderAccount: string;
  senderDevice: number;
  text: string;
  /** "system": a membership or title change, shown in the timeline (details in `system`). */
  direction: "in" | "out" | "system";
  /** Milliseconds: the server's time once known, else this device's clock (pending drafts). */
  time: number;
  /** The server's order. None while pending (it comes last), nor ever for a message that failed or a local notice. */
  convSeq?: string;
  /** For those last two: they belong right after the message with this convSeq. */
  afterSeq?: string;
  /** Outgoing only. */
  status?: OutgoingStatus;
  deliveredTo?: string[];
  readBy?: string[];
  /** Why it failed: for logs and developers, and a code an app can turn into its own words. */
  error?: string;
  errorCode?: string;
  /** Outgoing group messages: counts from the server's receipt summaries. */
  recipients?: number;
  deliveredCount?: number;
  readCount?: number;
  /** Incoming only. */
  read?: boolean;
  system?: SystemEvent;
  /** Set when this device couldn't decrypt the message (or couldn't trust its sender): why. `text` is empty. */
  undecryptable?: string;
  /** A file (SPEC.md §5.9); `text` is its caption. */
  attachment?: AttachmentInfo;
}

/** A file sent as a message: where its encrypted blob is, and how to open it. */
export interface AttachmentInfo {
  fileName: string;
  contentType: string;
  /** The file's real size in bytes. */
  size: number;
  /** Bytes of the encrypted (padded) blob on the server. */
  ciphertextSize: number;
  /** Hex: the 32-byte media key, and the blob's SHA-256. */
  key: string;
  digest: string;
  /** Hex, 16 bytes. Outgoing files get it once their upload finishes. */
  mediaId?: string;
  /** Outgoing, while uploading: bytes of the blob the server has. */
  uploaded?: number;
  /** This device has downloaded and decrypted it. */
  downloaded?: boolean;
}

export interface SystemEvent {
  event: "created" | "added" | "removed" | "left" | "promoted" | "demoted" | "renamed" | "safety-number-changed";
  /** "0" when the server made the change (promoting a new admin). */
  actor: string;
  accounts: string[];
  title?: string;
}

export interface Member {
  accountId: string;
  role: "admin" | "member";
}

export interface ConversationState {
  kind: "direct" | "group";
  /** Direct conversations: the other account. */
  peerAccount: string;
  /** Groups. */
  title?: string;
  members?: Member[];
  /** This account is no longer a member (removed, or left from another device). */
  left?: boolean;
  messages: StoredMessage[];
}

export interface OutboxItem {
  msgId: string;
  conversationId: string;
  /** Direct conversations; "" for groups. */
  peerAccount: string;
  group?: boolean;
  text: string;
  /** A file whose blob is uploaded: the message carries its pointer and key. */
  attachment?: AttachmentInfo;
  /** Times a recipient device had no keys yet; the message fails after a few. */
  notReady?: number;
}

/** A file waiting for its blob to be uploaded, before its message joins the outbox. */
export interface PendingUpload {
  msgId: string;
  conversationId: string;
  peerAccount: string;
  group?: boolean;
  /** The tus upload's URL once created, so a restart resumes it instead of starting over. */
  location?: string;
}

export interface PendingReceipt {
  conversationId: string;
  type: "delivered" | "read";
  refs: { senderAccount: string; msgId: string }[];
}

export interface ClientState {
  version: 1;
  /** Highest inbox seq processed and stored: the client's half of the sync cursor (SPEC.md §5.3). */
  highWaterSeq: string;
  conversations: Record<string, ConversationState>;
  outbox: OutboxItem[];
  /** Files being uploaded (SPEC.md §5.9); their encrypted copies wait in the client's MediaFiles. */
  uploads: PendingUpload[];
  pendingReceipts: PendingReceipt[];
  /** account id → username */
  profiles: Record<string, string>;
  /** Keys, sessions, and trusted device lists (SPEC.md §5.7). Never leaves the device. */
  crypto: CryptoState;
  /** A linked or recovered device has asked which conversations its account is in (once, on its first connection). */
  conversationsListed?: boolean;
  /** Hex: opens this account's backups (SPEC.md §5.11). Kept so a backup can be written offline. */
  backupKey?: string;
}

export function emptyState(): ClientState {
  return { version: 1, highWaterSeq: "0", conversations: {}, outbox: [], uploads: [], pendingReceipts: [], profiles: {}, crypto: emptyCryptoState() };
}

export interface ClientStore {
  load(): Promise<ClientState>;
  /** Must not resolve until `state` would survive a crash. */
  save(state: ClientState): Promise<void>;
}

/** Keeps state in memory only: for tests, and for clients that sync everything from scratch. */
export class MemoryStore implements ClientStore {
  private snapshot = JSON.stringify(emptyState());
  saves = 0;

  async load(): Promise<ClientState> {
    return JSON.parse(this.snapshot) as ClientState;
  }

  async save(state: ClientState): Promise<void> {
    this.snapshot = JSON.stringify(state);
    this.saves++;
  }
}
