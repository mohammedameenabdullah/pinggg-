/**
 * The Double Ratchet (Signal specification, revision 4), with HKDF-SHA-256 and
 * HMAC-SHA-256 as its KDFs and AES-256-GCM as its AEAD.
 *
 * - A symmetric ratchet derives a fresh key for every message (forward
 *   secrecy: a used key is deleted, so a stolen state can't decrypt the past).
 * - A Diffie-Hellman ratchet mixes in a new DH secret each time the direction
 *   of conversation changes (recovery after compromise: a stolen state stops
 *   working once both sides have sent again).
 * - Keys of skipped messages are kept, bounded, so messages may arrive out of
 *   order or never. A replayed message finds no key and is rejected.
 *
 * State is plain JSON (hex strings) so a client store can persist it.
 * Decryption works on a copy and commits only on success, so a forged or
 * replayed message can't damage the session.
 */
import { concat, dh, hex, hkdfSha256, hmacSha256, open, seal, u32, unhex, x25519KeyPair, type Bytes } from "./primitives.js";

/** Most message keys skipped in one step: a bound on work an attacker can cause. */
export const MAX_SKIP = 1_000;
/** Most skipped keys kept per session; the oldest go first. */
export const MAX_STORED_SKIPPED = 2_000;

export interface RatchetState {
  dhs: { secretKey: string; publicKey: string };
  dhr: string | null;
  rk: string;
  cks: string | null;
  ckr: string | null;
  ns: number;
  nr: number;
  pn: number;
  /** `${ratchet key hex}:${counter}` → message key hex */
  skipped: Record<string, string>;
  skippedOrder: string[];
}

export interface Header {
  ratchetKey: Bytes;
  previousCounter: number;
  counter: number;
}

const ONE = Uint8Array.of(0x01);
const TWO = Uint8Array.of(0x02);

function kdfRootKey(rootKey: Bytes, dhOutput: Bytes): [Bytes, Bytes] {
  const out = hkdfSha256(dhOutput, rootKey, "ncp/2 ratchet", 64);
  return [out.subarray(0, 32), out.subarray(32)];
}

/** Chain key → (next chain key, message key). */
function kdfChainKey(chainKey: Bytes): [Bytes, Bytes] {
  return [hmacSha256(chainKey, TWO), hmacSha256(chainKey, ONE)];
}

export const encodeHeader = (header: Header): Bytes => concat(header.ratchetKey, u32(header.previousCounter), u32(header.counter));

/** Alice, who started the session with X3DH; Bob's signed prekey is his first ratchet key. */
export function initiatorState(sharedSecret: Bytes, theirRatchetKey: Bytes): RatchetState {
  const dhs = x25519KeyPair();
  const [rk, cks] = kdfRootKey(sharedSecret, dh(dhs.secretKey, theirRatchetKey));
  return {
    dhs: { secretKey: hex(dhs.secretKey), publicKey: hex(dhs.publicKey) },
    dhr: hex(theirRatchetKey),
    rk: hex(rk),
    cks: hex(cks),
    ckr: null,
    ns: 0,
    nr: 0,
    pn: 0,
    skipped: {},
    skippedOrder: [],
  };
}

/** Bob, responding; his signed prekey pair is his first ratchet key pair. */
export function responderState(sharedSecret: Bytes, ourRatchetKeys: { secretKey: Bytes; publicKey: Bytes }): RatchetState {
  return {
    dhs: { secretKey: hex(ourRatchetKeys.secretKey), publicKey: hex(ourRatchetKeys.publicKey) },
    dhr: null,
    rk: hex(sharedSecret),
    cks: null,
    ckr: null,
    ns: 0,
    nr: 0,
    pn: 0,
    skipped: {},
    skippedOrder: [],
  };
}

export function ratchetEncrypt(state: RatchetState, plaintext: Bytes, associatedData: Bytes): { header: Header; ciphertext: Bytes } {
  if (!state.cks) throw new Error("no sending chain yet: the responder must receive before it can send");
  const [cks, messageKey] = kdfChainKey(unhex(state.cks));
  state.cks = hex(cks);
  const header: Header = { ratchetKey: unhex(state.dhs.publicKey), previousCounter: state.pn, counter: state.ns };
  state.ns += 1;
  return { header, ciphertext: seal(messageKey, "ncp/2 message", plaintext, concat(associatedData, encodeHeader(header))) };
}

/** Decrypts, updating `state` only if the message is authentic. Throws otherwise (forged, replayed, too far ahead). */
export function ratchetDecrypt(state: RatchetState, header: Header, ciphertext: Bytes, associatedData: Bytes): Bytes {
  const work: RatchetState = structuredClone(state);
  const plaintext = decryptInPlace(work, header, ciphertext, concat(associatedData, encodeHeader(header)));
  Object.assign(state, work);
  return plaintext;
}

function decryptInPlace(state: RatchetState, header: Header, ciphertext: Bytes, associatedData: Bytes): Bytes {
  const ratchetKey = hex(header.ratchetKey);
  const skippedId = `${ratchetKey}:${header.counter}`;
  const skippedKey = state.skipped[skippedId];
  if (skippedKey) {
    const plaintext = open(unhex(skippedKey), "ncp/2 message", ciphertext, associatedData);
    delete state.skipped[skippedId];
    state.skippedOrder = state.skippedOrder.filter((id) => id !== skippedId);
    return plaintext;
  }
  if (ratchetKey !== state.dhr) {
    skipMessageKeys(state, header.previousCounter);
    dhRatchet(state, header.ratchetKey);
  }
  skipMessageKeys(state, header.counter);
  const [ckr, messageKey] = kdfChainKey(unhex(state.ckr!));
  state.ckr = hex(ckr);
  state.nr += 1;
  return open(messageKey, "ncp/2 message", ciphertext, associatedData);
}

function skipMessageKeys(state: RatchetState, until: number): void {
  if (!state.ckr) return;
  if (until - state.nr > MAX_SKIP) throw new Error("too many skipped messages");
  let ckr = unhex(state.ckr);
  while (state.nr < until) {
    const [next, messageKey] = kdfChainKey(ckr);
    const id = `${state.dhr}:${state.nr}`;
    state.skipped[id] = hex(messageKey);
    state.skippedOrder.push(id);
    if (state.skippedOrder.length > MAX_STORED_SKIPPED) delete state.skipped[state.skippedOrder.shift()!];
    ckr = next;
    state.nr += 1;
  }
  state.ckr = hex(ckr);
}

function dhRatchet(state: RatchetState, theirRatchetKey: Bytes): void {
  state.pn = state.ns;
  state.ns = 0;
  state.nr = 0;
  state.dhr = hex(theirRatchetKey);
  const [rk1, ckr] = kdfRootKey(unhex(state.rk), dh(unhex(state.dhs.secretKey), theirRatchetKey));
  state.ckr = hex(ckr);
  const next = x25519KeyPair();
  state.dhs = { secretKey: hex(next.secretKey), publicKey: hex(next.publicKey) };
  const [rk2, cks] = kdfRootKey(rk1, dh(next.secretKey, theirRatchetKey));
  state.rk = hex(rk2);
  state.cks = hex(cks);
}
