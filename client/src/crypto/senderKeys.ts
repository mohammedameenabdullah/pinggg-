/**
 * Sender keys for groups (as in Signal and WhatsApp): each member device has,
 * per group, a hash-ratchet chain and an Ed25519 signing key. A message is
 * encrypted once under the chain's next key and signed, and the server copies
 * the one ciphertext to every member device. Forward secrecy comes from the
 * hash ratchet; signatures stop one member from forging another's messages
 * (the chain key itself is shared with the whole group).
 */
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { SenderKeyMessageSchema } from "@network-chat/protocol";
import { concat, ed25519KeyPair, hex, hmacSha256, open, random, seal, sign, text, u32, unhex, verify, type Bytes } from "./primitives.js";

export const MAX_SENDER_KEY_SKIP = 2_000;

export interface OwnSenderKey {
  keyId: number;
  iteration: number;
  chainKey: string;
  signingSecret: string;
  signingPublic: string;
  /** "account:device" of each device that has been given this key. */
  distributedTo: string[];
}

export interface PeerSenderKey {
  keyId: number;
  /** The iteration `chainKey` is at: the next message this device expects. */
  iteration: number;
  chainKey: string;
  signingPublic: string;
  skipped: Record<string, string>;
  skippedOrder: string[];
}

export interface Distribution {
  keyId: number;
  iteration: number;
  chainKey: Bytes;
  signingKey: Bytes;
}

const ONE = Uint8Array.of(0x01);
const TWO = Uint8Array.of(0x02);
const step = (chainKey: Bytes): [Bytes, Bytes] => [hmacSha256(chainKey, TWO), hmacSha256(chainKey, ONE)];
const signedPart = (keyId: number, iteration: number, ciphertext: Bytes) => concat(text("ncp/2 sender key"), Uint8Array.of(0), u32(keyId), u32(iteration), ciphertext);

export function newSenderKey(): OwnSenderKey {
  const signing = ed25519KeyPair();
  return {
    keyId: new DataView(random(4).buffer).getUint32(0) || 1,
    iteration: 0,
    chainKey: hex(random(32)),
    signingSecret: hex(signing.secretKey),
    signingPublic: hex(signing.publicKey),
    distributedTo: [],
  };
}

/** What another member needs to decrypt this sender's messages from now on (not before). */
export function distributionOf(own: OwnSenderKey): Distribution {
  return { keyId: own.keyId, iteration: own.iteration, chainKey: unhex(own.chainKey), signingKey: unhex(own.signingPublic) };
}

export function groupEncrypt(own: OwnSenderKey, plaintext: Bytes, associatedData: Bytes): Bytes {
  const [next, messageKey] = step(unhex(own.chainKey));
  const iteration = own.iteration;
  own.chainKey = hex(next);
  own.iteration += 1;
  const ciphertext = seal(messageKey, "ncp/2 sender key", plaintext, associatedData);
  const signature = sign(signedPart(own.keyId, iteration, ciphertext), unhex(own.signingSecret));
  return toBinary(SenderKeyMessageSchema, create(SenderKeyMessageSchema, { keyId: own.keyId, iteration, ciphertext, signature }));
}

export function installSenderKey(distribution: Distribution): PeerSenderKey {
  return {
    keyId: distribution.keyId,
    iteration: distribution.iteration,
    chainKey: hex(distribution.chainKey),
    signingPublic: hex(distribution.signingKey),
    skipped: {},
    skippedOrder: [],
  };
}

/** The key id a group message was encrypted under, to pick the right sender key. */
export const senderKeyIdOf = (message: Bytes): number => fromBinary(SenderKeyMessageSchema, message).keyId;

/** Decrypts, updating `peer` only if the message is authentic. Throws on forgery, replay, or a wrong key. */
export function groupDecrypt(peer: PeerSenderKey, message: Bytes, associatedData: Bytes): Bytes {
  const parsed = fromBinary(SenderKeyMessageSchema, message);
  if (parsed.keyId !== peer.keyId) throw new Error("message is for a different sender key");
  if (!verify(parsed.signature, signedPart(parsed.keyId, parsed.iteration, parsed.ciphertext), unhex(peer.signingPublic))) {
    throw new Error("bad sender key signature");
  }
  const work: PeerSenderKey = structuredClone(peer);
  let messageKey: Bytes;
  const skipped = work.skipped[String(parsed.iteration)];
  if (skipped) {
    messageKey = unhex(skipped);
    delete work.skipped[String(parsed.iteration)];
    work.skippedOrder = work.skippedOrder.filter((id) => id !== String(parsed.iteration));
  } else {
    if (parsed.iteration < work.iteration) throw new Error("old or replayed group message");
    if (parsed.iteration - work.iteration > MAX_SENDER_KEY_SKIP) throw new Error("too many skipped group messages");
    let chainKey = unhex(work.chainKey);
    while (work.iteration < parsed.iteration) {
      const [next, key] = step(chainKey);
      work.skipped[String(work.iteration)] = hex(key);
      work.skippedOrder.push(String(work.iteration));
      if (work.skippedOrder.length > MAX_SENDER_KEY_SKIP) delete work.skipped[work.skippedOrder.shift()!];
      chainKey = next;
      work.iteration += 1;
    }
    const [next, key] = step(chainKey);
    messageKey = key;
    work.chainKey = hex(next);
    work.iteration += 1;
  }
  const plaintext = open(messageKey, "ncp/2 sender key", parsed.ciphertext, associatedData);
  Object.assign(peer, work);
  return plaintext;
}
