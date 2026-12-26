import { createPublicKey, verify } from "node:crypto";

/** True if `signature` is a valid Ed25519 signature of `data` by the raw 32-byte public key. */
export function verifyEd25519(publicKey: Uint8Array, data: Uint8Array, signature: Uint8Array): boolean {
  try {
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(publicKey).toString("base64url") }, format: "jwk" });
    return verify(null, data, key, signature);
  } catch {
    return false;
  }
}
