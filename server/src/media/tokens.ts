/**
 * Media tokens (SPEC.md §5.9): what the real-time channel hands out
 * (MEDIA_TOKEN) so a device can use the media service over HTTPS.
 *
 * The control plane (the authenticated real-time connection) issues them; the
 * data plane (HTTP uploads) only checks them. They're stateless, an HMAC over
 * who and until when, so any media server holding the secret can check one
 * without a database lookup, and media can run on separate machines from the
 * gateways.
 *
 *   token = base64url( 0x01 || account u64 || device u32 || expires_ms u64 || HMAC-SHA256(secret, those 21 bytes) )
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { DeviceAddress } from "../store.js";

const VERSION = 1;
const BODY_BYTES = 21;
const MAC_BYTES = 32;

export class MediaTokens {
  constructor(
    private readonly secret: Uint8Array,
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  issue(address: DeviceAddress): { token: string; expiresMs: number } {
    const expiresMs = this.now() + this.ttlMs;
    const body = Buffer.alloc(BODY_BYTES);
    body.writeUInt8(VERSION, 0);
    body.writeBigUInt64BE(address.accountId, 1);
    body.writeUInt32BE(address.deviceId, 9);
    body.writeBigUInt64BE(BigInt(expiresMs), 13);
    return { token: Buffer.concat([body, this.mac(body)]).toString("base64url"), expiresMs };
  }

  /** The device a token was issued to, or null if it's malformed, forged, or expired. */
  verify(token: string): DeviceAddress | null {
    const bytes = Buffer.from(token, "base64url");
    if (bytes.length !== BODY_BYTES + MAC_BYTES || bytes.toString("base64url") !== token) return null;
    const body = bytes.subarray(0, BODY_BYTES);
    if (!timingSafeEqual(bytes.subarray(BODY_BYTES), this.mac(body))) return null;
    if (body.readUInt8(0) !== VERSION) return null;
    if (Number(body.readBigUInt64BE(13)) <= this.now()) return null;
    return { accountId: body.readBigUInt64BE(1), deviceId: body.readUInt32BE(9) };
  }

  private mac(body: Uint8Array): Buffer {
    return createHmac("sha256", this.secret).update(body).digest();
  }
}
