/**
 * Pairwise sessions between two devices: X3DH to start one, the Double Ratchet
 * for every message, and the wire format (PairwiseMessage) around them.
 *
 * Each remote device keeps a current session plus a few previous ones. If two
 * devices start sessions with each other at the same moment, each receives the
 * other's PrekeyMessage; decrypting tries every kept session and promotes
 * whichever works, so the two converge on one without any extra messages.
 */
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { PairwiseMessageSchema } from "@network-chat/protocol";
import { hex, unhex, type Bytes } from "./primitives.js";
import { initiatorState, ratchetDecrypt, ratchetEncrypt, responderState, type Header, type RatchetState } from "./ratchet.js";
import { x3dhInitiate, x3dhRespond, type PrekeyBundle } from "./x3dh.js";

const KEPT_PREVIOUS = 3;

export interface SessionRecord {
  ratchet: RatchetState;
  /** Set until the other device answers: our messages carry the X3DH data it needs to join. */
  pending?: { signedPrekeyId: number; oneTimePrekeyId: number; baseKey: string };
  /** Set on sessions the other device started: its X3DH base key, to recognise repeats of its PrekeyMessage. */
  theirBaseKey?: string;
}

export interface DeviceSessions {
  current: SessionRecord | null;
  previous: SessionRecord[];
}

export const emptySessions = (): DeviceSessions => ({ current: null, previous: [] });

/** Our private prekeys, as the decrypting side needs them. */
export interface OwnPrekeys {
  signedPrekey(keyId: number): { secretKey: Bytes; publicKey: Bytes } | null;
  oneTimePrekey(keyId: number): Bytes | null;
}

/** Starts a session from another device's prekey bundle (we're the initiator). */
export function startSession(sessions: DeviceSessions, ourIdentitySecret: Bytes, bundle: PrekeyBundle): void {
  const x3dh = x3dhInitiate(ourIdentitySecret, bundle);
  promote(sessions, {
    ratchet: initiatorState(x3dh.sharedSecret, bundle.signedPrekey.publicKey),
    pending: { signedPrekeyId: x3dh.signedPrekeyId, oneTimePrekeyId: x3dh.oneTimePrekeyId, baseKey: hex(x3dh.baseKey) },
  });
}

function promote(sessions: DeviceSessions, session: SessionRecord): void {
  const others = [sessions.current, ...sessions.previous].filter((s): s is SessionRecord => s !== null && s !== session);
  sessions.current = session;
  sessions.previous = others.slice(0, KEPT_PREVIOUS);
}

export function encryptPairwise(sessions: DeviceSessions, plaintext: Bytes, associatedData: Bytes): Bytes {
  const session = sessions.current;
  if (!session) throw new Error("no session with this device");
  const { header, ciphertext } = ratchetEncrypt(session.ratchet, plaintext, associatedData);
  const message = { ratchetKey: header.ratchetKey, previousCounter: header.previousCounter, counter: header.counter, ciphertext };
  return toBinary(
    PairwiseMessageSchema,
    create(PairwiseMessageSchema, {
      kind: session.pending
        ? {
            case: "prekey",
            value: { signedPrekeyId: session.pending.signedPrekeyId, oneTimePrekeyId: session.pending.oneTimePrekeyId, baseKey: unhex(session.pending.baseKey), message },
          }
        : { case: "ratchet", value: message },
    }),
  );
}

export interface DecryptResult {
  plaintext: Bytes;
  /** A one-time prekey this message used up: delete its secret now. */
  usedOneTimePrekey?: number;
}

/**
 * Decrypts a message from a device whose identity key is `theirIdentityKey`
 * (taken from its account's verified device list). Throws if no session and
 * no prekey can decrypt it: forged, replayed, or from a session we lost.
 */
export function decryptPairwise(
  sessions: DeviceSessions,
  ourIdentitySecret: Bytes,
  prekeys: OwnPrekeys,
  theirIdentityKey: Bytes,
  bytes: Bytes,
  associatedData: Bytes,
): DecryptResult {
  const message = fromBinary(PairwiseMessageSchema, bytes);
  if (message.kind.case === undefined) throw new Error("empty pairwise message");
  const ratchet = message.kind.case === "prekey" ? message.kind.value.message : message.kind.value;
  if (!ratchet) throw new Error("prekey message without a ratchet message");
  const header: Header = { ratchetKey: ratchet.ratchetKey, previousCounter: ratchet.previousCounter, counter: ratchet.counter };

  // A session we already have (including one this device started with us: same base key).
  const candidates = [sessions.current, ...sessions.previous].filter((s): s is SessionRecord => s !== null);
  const baseKey = message.kind.case === "prekey" ? hex(message.kind.value.baseKey) : null;
  for (const session of candidates) {
    if (baseKey && session.theirBaseKey !== baseKey) continue;
    try {
      const plaintext = ratchetDecrypt(session.ratchet, header, ratchet.ciphertext, associatedData);
      delete session.pending; // they've answered: they have the session
      promote(sessions, session);
      return { plaintext };
    } catch {
      // try the next one
    }
  }
  if (message.kind.case !== "prekey") throw new Error("no session can decrypt this message");

  // A new session that device started with us (we're the responder).
  const prekey = message.kind.value;
  const signedPrekey = prekeys.signedPrekey(prekey.signedPrekeyId);
  if (!signedPrekey) throw new Error("unknown signed prekey");
  const oneTime = prekey.oneTimePrekeyId ? prekeys.oneTimePrekey(prekey.oneTimePrekeyId) : null;
  if (prekey.oneTimePrekeyId && !oneTime) throw new Error("one-time prekey already used");
  const sharedSecret = x3dhRespond(ourIdentitySecret, signedPrekey.secretKey, oneTime, theirIdentityKey, prekey.baseKey);
  const session: SessionRecord = { ratchet: responderState(sharedSecret, signedPrekey), theirBaseKey: baseKey! };
  const plaintext = ratchetDecrypt(session.ratchet, header, ratchet.ciphertext, associatedData);
  promote(sessions, session);
  return { plaintext, usedOneTimePrekey: prekey.oneTimePrekeyId || undefined };
}

