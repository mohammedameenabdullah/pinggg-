/**
 * Identifiers and byte strings that clients and the server must compute the
 * same way (protocol/SPEC.md §4, §5.1).
 */
import { sha256 } from "@noble/hashes/sha2.js";

export const MSG_ID_BYTES = 16;
export const CONVERSATION_ID_BYTES = 16;
export const SERVER_NONCE_BYTES = 32;

const utf8 = new TextEncoder();

function u64(value: bigint): Uint8Array {
  if (value < 0n || value > 0xffff_ffff_ffff_ffffn) throw new RangeError(`not a u64: ${value}`);
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value);
  return bytes;
}

function u32(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new RangeError(`not a u32: ${value}`);
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * A 16-byte UUIDv7 (RFC 9562): 48 bits of Unix milliseconds, then randomness.
 * Time-ordered, so ids sort roughly by creation, and unique without coordination.
 */
export function uuidv7(now: number = Date.now()): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(MSG_ID_BYTES);
  crypto.getRandomValues(bytes);
  const view = new DataView(bytes.buffer);
  view.setUint16(0, Math.floor(now / 2 ** 32) & 0xffff);
  view.setUint32(2, now % 2 ** 32);
  bytes[6] = (bytes[6] & 0x0f) | 0x70; // version 7
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 9562 variant
  return bytes;
}

/**
 * The id of the direct conversation between two accounts. Both sides derive the
 * same 16 bytes without asking the server:
 * SHA-256("ncp/2 direct" || 0x00 || min(a,b) || max(a,b))[0..16].
 */
export function directConversationId(a: bigint, b: bigint): Uint8Array<ArrayBuffer> {
  const [low, high] = a < b ? [a, b] : [b, a];
  const digest = sha256(concatBytes(utf8.encode("ncp/2 direct"), Uint8Array.of(0), u64(low), u64(high)));
  return Uint8Array.from(digest.subarray(0, CONVERSATION_ID_BYTES));
}

/** The bytes a device signs in AUTH: "ncp/2 auth" || 0x00 || server_nonce || account_id (u64) || device_id (u32). */
export function authTranscript(serverNonce: Uint8Array, accountId: bigint, deviceId: number): Uint8Array<ArrayBuffer> {
  if (serverNonce.length !== SERVER_NONCE_BYTES) throw new RangeError(`server nonce must be ${SERVER_NONCE_BYTES} bytes`);
  return concatBytes(utf8.encode("ncp/2 auth"), Uint8Array.of(0), serverNonce, u64(accountId), u32(deviceId));
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The set of devices a group message is encrypted for, as one hash:
 * SHA-256 of each (account_id u64 || device_id u32), sorted. The sender sends
 * it with a shared ciphertext; the server compares it with its own set
 * (SPEC.md §5.7).
 */
export function devicesHash(devices: { accountId: bigint; deviceId: number }[]): Uint8Array<ArrayBuffer> {
  const sorted = [...devices].sort((a, b) => (a.accountId === b.accountId ? a.deviceId - b.deviceId : a.accountId < b.accountId ? -1 : 1));
  return Uint8Array.from(sha256(concatBytes(...sorted.map((device) => concatBytes(u64(device.accountId), u32(device.deviceId))))));
}

/** The bytes a signed prekey's signature covers: "ncp/2 signed prekey" || 0x00 || key_id (u32) || public_key. */
export function signedPrekeyTranscript(keyId: number, publicKey: Uint8Array): Uint8Array<ArrayBuffer> {
  return concatBytes(utf8.encode("ncp/2 signed prekey"), Uint8Array.of(0), u32(keyId), publicKey);
}

/** The bytes a device list's signature covers: "ncp/2 device list" || 0x00 || list. */
export function deviceListTranscript(list: Uint8Array): Uint8Array<ArrayBuffer> {
  return concatBytes(utf8.encode("ncp/2 device list"), Uint8Array.of(0), list);
}

/**
 * An account's primary device, the one whose key is the account key: the
 * lowest-numbered of its current devices (SPEC.md §5.7). Ids only go up, and
 * recovery removes every earlier device, so this is device 1 until the account
 * is recovered, and then the recovered device.
 */
export function primaryDevice<T extends { deviceId: number }>(devices: Iterable<T>): T | undefined {
  let lowest: T | undefined;
  for (const device of devices) if (!lowest || device.deviceId < lowest.deviceId) lowest = device;
  return lowest;
}
