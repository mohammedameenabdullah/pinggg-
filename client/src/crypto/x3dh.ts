/**
 * X3DH key agreement (Signal specification, revision 1): how a device starts a
 * session with another device that may be offline, using the prekeys it left
 * on the server. Identity keys are the devices' Ed25519 keys, used for
 * Diffie-Hellman through their X25519 form.
 */
import { verifySignedPrekey } from "./misc.js";
import { concat, dh, hkdfSha256, identityDhPublic, identityDhSecret, x25519KeyPair, type Bytes } from "./primitives.js";

export interface PrekeyBundle {
  identityKey: Bytes; // Ed25519
  signedPrekey: { keyId: number; publicKey: Bytes; signature: Bytes };
  oneTimePrekey?: { keyId: number; publicKey: Bytes };
}

/** X3DH's F: 32 bytes of 0xFF, so the KDF input can't be mistaken for an XEdDSA one. */
const F = new Uint8Array(32).fill(0xff);

const derive = (parts: Bytes[]) => hkdfSha256(concat(F, ...parts), new Uint8Array(32), "ncp/2 x3dh", 32);

/** Alice's side. Throws if the signed prekey isn't signed by the identity key it came with. */
export function x3dhInitiate(ourIdentitySecret: Bytes, bundle: PrekeyBundle) {
  const { signedPrekey, oneTimePrekey } = bundle;
  if (!verifySignedPrekey(signedPrekey.keyId, signedPrekey.publicKey, signedPrekey.signature, bundle.identityKey)) {
    throw new Error("the signed prekey's signature doesn't verify");
  }
  const ephemeral = x25519KeyPair();
  const parts = [
    dh(identityDhSecret(ourIdentitySecret), signedPrekey.publicKey), // DH1 = DH(IK_A, SPK_B)
    dh(ephemeral.secretKey, identityDhPublic(bundle.identityKey)), // DH2 = DH(EK_A, IK_B)
    dh(ephemeral.secretKey, signedPrekey.publicKey), // DH3 = DH(EK_A, SPK_B)
  ];
  if (oneTimePrekey) parts.push(dh(ephemeral.secretKey, oneTimePrekey.publicKey)); // DH4 = DH(EK_A, OPK_B)
  return {
    sharedSecret: derive(parts),
    baseKey: ephemeral.publicKey,
    signedPrekeyId: signedPrekey.keyId,
    oneTimePrekeyId: oneTimePrekey?.keyId ?? 0,
  };
}

/** Bob's side, computing the same secret from his private prekeys. */
export function x3dhRespond(
  ourIdentitySecret: Bytes,
  signedPrekeySecret: Bytes,
  oneTimePrekeySecret: Bytes | null,
  theirIdentityKey: Bytes,
  baseKey: Bytes,
): Bytes {
  const parts = [
    dh(signedPrekeySecret, identityDhPublic(theirIdentityKey)),
    dh(identityDhSecret(ourIdentitySecret), baseKey),
    dh(signedPrekeySecret, baseKey),
  ];
  if (oneTimePrekeySecret) parts.push(dh(oneTimePrekeySecret, baseKey));
  return derive(parts);
}
