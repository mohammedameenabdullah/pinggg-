/**
 * Padding, signed prekeys, signed device lists, and safety numbers
 * (protocol/SPEC.md §5.7).
 */
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { deviceListTranscript, DeviceListSchema, signedPrekeyTranscript, type DeviceList } from "@network-chat/protocol";
import { concat, sha512, sign, u64, verify, x25519KeyPair, type Bytes, type KeyPair } from "./primitives.js";

// ---- Padding ----------------------------------------------------------------------------------

const BLOCK = 160;

/** Pads to a multiple of 160 bytes (ISO/IEC 7816-4: 0x80, then zeros), so sizes leak only coarsely. */
export function pad(plaintext: Bytes): Bytes {
  const padded = new Uint8Array(Math.ceil((plaintext.length + 1) / BLOCK) * BLOCK);
  padded.set(plaintext);
  padded[plaintext.length] = 0x80;
  return padded;
}

export function unpad(padded: Bytes): Bytes {
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  if (end < 0 || padded[end] !== 0x80) throw new Error("bad padding");
  return padded.subarray(0, end);
}

// ---- Prekeys ----------------------------------------------------------------------------------

/** The same bytes the server checks (protocol/src/ids.ts), so both sides agree on what's signed. */
export const signedPrekeyMessage = signedPrekeyTranscript;

export interface SignedPrekeyPair extends KeyPair {
  keyId: number;
  signature: Bytes;
}

export function createSignedPrekey(keyId: number, identitySecret: Bytes): SignedPrekeyPair {
  const pair = x25519KeyPair();
  return { keyId, ...pair, signature: sign(signedPrekeyMessage(keyId, pair.publicKey), identitySecret) };
}

export const verifySignedPrekey = (keyId: number, publicKey: Bytes, signature: Bytes, identityPublic: Bytes): boolean =>
  verify(signature, signedPrekeyMessage(keyId, publicKey), identityPublic);

// ---- Device lists -------------------------------------------------------------------------------

const deviceListMessage = deviceListTranscript;

export interface DeviceListContent {
  accountId: bigint;
  version: number;
  devices: { deviceId: number; signingKey: Bytes }[];
}

/** Signs a device list with the account key (the primary device's identity key). */
export function signDeviceList(content: DeviceListContent, accountSecret: Bytes): { list: Bytes; signature: Bytes } {
  const list = toBinary(DeviceListSchema, create(DeviceListSchema, { ...content, issuedMs: BigInt(Date.now()) }));
  return { list, signature: sign(deviceListMessage(list), accountSecret) };
}

/** The list, if `signature` is the account key's and it's about `accountId`; otherwise null. */
export function verifyDeviceList(signed: { list: Bytes; signature: Bytes }, accountKey: Bytes, accountId: bigint): DeviceList | null {
  if (!verify(signed.signature, deviceListMessage(signed.list), accountKey)) return null;
  try {
    const list = fromBinary(DeviceListSchema, signed.list);
    return list.accountId === accountId ? list : null;
  } catch {
    return null;
  }
}

// ---- Safety numbers -------------------------------------------------------------------------------

const ITERATIONS = 5_200;

/** 30 digits for one account: 5,200 rounds of SHA-512 over its key and id (after Signal's numeric fingerprints). */
export function fingerprintDigits(accountKey: Bytes, accountId: bigint): string {
  let hash = sha512(concat(Uint8Array.of(0, 0), accountKey, u64(accountId)));
  for (let i = 1; i < ITERATIONS; i++) hash = sha512(concat(hash, accountKey));
  let digits = "";
  for (let chunk = 0; chunk < 6; chunk++) {
    let value = 0n;
    for (let i = 0; i < 5; i++) value = (value << 8n) | BigInt(hash[chunk * 5 + i]);
    digits += (value % 100_000n).toString().padStart(5, "0");
  }
  return digits;
}

/** A short fingerprint of one device's key, for comparing on two screens when linking: "1234 5678 9012". */
export const deviceFingerprint = (publicKey: Bytes): string => fingerprintDigits(publicKey, 0n).slice(0, 12).match(/.{4}/g)!.join(" ");

/** The 60-digit safety number of two accounts, the same from both sides, in groups of five. */
export function safetyNumber(a: { accountId: bigint; accountKey: Bytes }, b: { accountId: bigint; accountKey: Bytes }): string {
  const [first, second] = a.accountId < b.accountId ? [a, b] : [b, a];
  const digits = fingerprintDigits(first.accountKey, first.accountId) + fingerprintDigits(second.accountKey, second.accountId);
  return digits.match(/.{5}/g)!.join(" ");
}
