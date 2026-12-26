/**
 * The primitives everything else is built from, all from the audited @noble
 * libraries: X25519 and Ed25519 (curves), HKDF/HMAC/SHA-2 (hashes), and
 * AES-256-GCM (ciphers). Nothing in this folder implements a primitive; the
 * protocols on top (X3DH, the Double Ratchet, sender keys) follow Signal's
 * published specifications (protocol/SPEC.md §5.7).
 */
import { gcm } from "@noble/ciphers/aes.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";

export type Bytes = Uint8Array;

const utf8 = new TextEncoder();
export const text = (value: string): Bytes => utf8.encode(value);

export function concat(...parts: Bytes[]): Bytes {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function u32(value: number): Bytes {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}

export function u64(value: bigint): Bytes {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, value);
  return out;
}

export function equal(a: Bytes, b: Bytes): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

export const hex = (bytes: Bytes): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
export const unhex = (value: string): Bytes => Uint8Array.from(value.match(/../g) ?? [], (byte) => parseInt(byte, 16));
export const random = (length: number): Bytes => crypto.getRandomValues(new Uint8Array(length));

// ---- Key agreement and signatures ------------------------------------------------------

export interface KeyPair {
  secretKey: Bytes;
  publicKey: Bytes;
}

export function x25519KeyPair(): KeyPair {
  const secretKey = x25519.utils.randomSecretKey();
  return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
}

export const dh = (secretKey: Bytes, publicKey: Bytes): Bytes => x25519.getSharedSecret(secretKey, publicKey);

/** An Ed25519 identity key's X25519 form (the birational map), for Diffie-Hellman. */
export const identityDhPublic = (ed25519Public: Bytes): Bytes => ed25519.utils.toMontgomery(ed25519Public);
export const identityDhSecret = (ed25519Secret: Bytes): Bytes => ed25519.utils.toMontgomerySecret(ed25519Secret);

export function ed25519KeyPair(): KeyPair {
  const secretKey = ed25519.utils.randomSecretKey();
  return { secretKey, publicKey: ed25519.getPublicKey(secretKey) };
}

export const sign = (message: Bytes, secretKey: Bytes): Bytes => ed25519.sign(message, secretKey);

export function verify(signature: Bytes, message: Bytes, publicKey: Bytes): boolean {
  try {
    return ed25519.verify(signature, message, publicKey);
  } catch {
    return false;
  }
}

// ---- Derivation -------------------------------------------------------------------------

export const hkdfSha256 = (ikm: Bytes, salt: Bytes, info: string, length: number): Bytes => hkdf(sha256, ikm, salt, text(info), length);
export const hmacSha256 = (key: Bytes, data: Bytes): Bytes => hmac(sha256, key, data);
export { sha256, sha512 };

// ---- Authenticated encryption ----------------------------------------------------------------

/**
 * AES-256-GCM under a key used for exactly one message. The key and nonce both
 * come from that message's unique key, so a nonce can never repeat under the
 * same AES key.
 */
export function seal(messageKey: Bytes, purpose: string, plaintext: Bytes, associatedData: Bytes): Bytes {
  const material = hkdfSha256(messageKey, new Uint8Array(32), purpose, 44);
  return gcm(material.subarray(0, 32), material.subarray(32), associatedData).encrypt(plaintext);
}

/** Throws if the ciphertext or its associated data was changed, or the key is wrong. */
export function open(messageKey: Bytes, purpose: string, ciphertext: Bytes, associatedData: Bytes): Bytes {
  const material = hkdfSha256(messageKey, new Uint8Array(32), purpose, 44);
  return gcm(material.subarray(0, 32), material.subarray(32), associatedData).decrypt(ciphertext);
}
