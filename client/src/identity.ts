/**
 * A device's identity: which account and device it is, and the Ed25519 key it
 * signs AUTH challenges with (SPEC.md §4). Signing uses @noble/curves, so the
 * same code works in browsers and Node; the server verifies with Node's own
 * crypto, and the two agree because both implement RFC 8032.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { authTranscript } from "@network-chat/protocol";
import type { SeedKeys } from "./e2ee.js";

export interface DeviceKeys {
  secretKey: Uint8Array;
  publicKey: Uint8Array;
}

export interface Identity {
  accountId: bigint;
  deviceId: number;
  /** This device's key is the account key (SPEC.md §5.7). It never changes: a primary stops being one only by being revoked. */
  primary: boolean;
  username: string;
  /** Ed25519: signs AUTH, and is the device's identity key for end-to-end encryption (SPEC.md §5.7). */
  secretKey: Uint8Array;
  /** The prekeys uploaded when the device was registered or linked; the client adopts them on first start. */
  seedKeys?: SeedKeys;
}

/** JSON-safe form for storing an identity. */
export interface SerializedIdentity {
  account_id: string;
  device_id: number;
  /** Left out: device 1 is the primary. */
  primary?: boolean;
  username: string;
  secret_key: string; // base64url
  seed_keys?: SeedKeys;
}

export function generateDeviceKeys(): DeviceKeys {
  const secretKey = ed25519.utils.randomSecretKey();
  return { secretKey, publicKey: ed25519.getPublicKey(secretKey) };
}

export function signAuthChallenge(identity: Identity, serverNonce: Uint8Array): Uint8Array {
  return ed25519.sign(authTranscript(serverNonce, identity.accountId, identity.deviceId), identity.secretKey);
}

const base64url = {
  encode: (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
  decode: (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0)),
};
export { base64url };

export function serializeIdentity(identity: Identity): SerializedIdentity {
  return {
    account_id: identity.accountId.toString(),
    device_id: identity.deviceId,
    primary: identity.primary,
    username: identity.username,
    secret_key: base64url.encode(identity.secretKey),
    ...(identity.seedKeys ? { seed_keys: identity.seedKeys } : {}),
  };
}

export function parseIdentity(json: SerializedIdentity): Identity {
  return {
    accountId: BigInt(json.account_id),
    deviceId: json.device_id,
    primary: json.primary ?? json.device_id === 1,
    username: json.username,
    secretKey: base64url.decode(json.secret_key),
    seedKeys: json.seed_keys,
  };
}
