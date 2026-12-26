/**
 * Keys and devices (SPEC.md §5.7, §5.8, §5.10): prekey upload and fetch, the
 * signed device list, linking new devices, and recovering an account.
 *
 * The server checks every signature it can, so a bad upload is refused early,
 * but clients don't depend on these checks: they verify the same signatures
 * themselves. A server that skipped them still couldn't get a device onto a
 * list that clients accept.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  bytesEqual,
  deviceListTranscript,
  DeviceListSchema,
  FrameType,
  Kind,
  KeysUploadSchema,
  primaryDevice,
  ProtocolError_Code,
  signedPrekeyTranscript,
  uuidv7,
  type DeviceList,
  type PayloadOf,
} from "@network-chat/protocol";
import type { Limits } from "../config.js";
import { verifyEd25519 } from "../lib/ed25519.js";
import type { DeviceAddress, KeyBundleRecord, LinkRequestRecord, PrekeyUpload, Recovery, Store } from "../store.js";
import { encodeEnvelope } from "./envelopes.js";
import { badRequest, RequestError } from "./errors.js";
import type { DeliveryBus } from "../cluster/directory.js";

type KeysUpload = PayloadOf<typeof FrameType.KEYS_UPLOAD>;
type DeviceListPublish = PayloadOf<typeof FrameType.DEVICE_LIST_PUBLISH>;

/** Crockford's base32: no I, L, O, or U, so a code read aloud or retyped survives. */
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 10; // 50 bits

const forbidden = (message: string) => new RequestError(ProtocolError_Code.FORBIDDEN, message);
const sha256 = (value: string) => createHash("sha256").update(value).digest();

/** "abcde-fghjk", "ABCDE FGHJK", "abcdefghjk" all name the same code. */
export const normalizeLinkCode = (code: string) => code.toUpperCase().replace(/[^0-9A-Z]/g, "");

export const prekeysOf = (upload: KeysUpload): PrekeyUpload => ({
  signedPrekey: upload.signedPrekey,
  oneTimePrekeys: upload.oneTimePrekeys,
});

export type LinkStatus = { status: "pending" } | { status: "approved"; accountId: bigint; deviceId: number; username: string };

export class Keys {
  constructor(
    private readonly store: Store,
    private readonly bus: DeliveryBus,
    private readonly limits: Limits,
    private readonly log: (message: string) => void,
  ) {}

  /** What's wrong with an upload for a device whose identity key is `identityKey`, or null if nothing. */
  checkUpload(identityKey: Uint8Array, upload: PrekeyUpload): string | null {
    const { signedPrekey, oneTimePrekeys } = upload;
    if (signedPrekey) {
      if (signedPrekey.keyId <= 0) return "key ids start at 1";
      if (signedPrekey.publicKey.length !== 32) return "a signed prekey is a 32-byte X25519 key";
      if (!verifyEd25519(identityKey, signedPrekeyTranscript(signedPrekey.keyId, signedPrekey.publicKey), signedPrekey.signature)) {
        return "the signed prekey's signature doesn't verify with the device's key";
      }
    }
    if (oneTimePrekeys.length > this.limits.maxPrekeysPerUpload) return `at most ${this.limits.maxPrekeysPerUpload} one-time prekeys per upload`;
    const ids = new Set<number>();
    for (const key of oneTimePrekeys) {
      if (key.keyId <= 0) return "key ids start at 1";
      if (key.publicKey.length !== 32) return "a one-time prekey is a 32-byte X25519 key";
      if (ids.has(key.keyId)) return `one-time prekey ${key.keyId} appears twice`;
      ids.add(key.keyId);
    }
    return null;
  }

  async status(address: DeviceAddress) {
    return this.store.keyStatus(address);
  }

  async upload(address: DeviceAddress, message: KeysUpload): Promise<{ oneTimePrekeys: number; signedPrekeyId: number }> {
    const identityKey = await this.store.signingKey(address);
    if (!identityKey) throw forbidden("this device was revoked");
    const upload = prekeysOf(message);
    const problem = this.checkUpload(identityKey, upload);
    if (problem) throw badRequest(problem);
    return this.store.transaction(async (client) => {
      await this.store.installPrekeys(client, address, upload);
      const status = await this.store.keyStatus(address, client);
      if (status.oneTimePrekeys > this.limits.maxStoredPrekeys) throw badRequest(`at most ${this.limits.maxStoredPrekeys} one-time prekeys are kept per device`);
      return status;
    });
  }

  /** Bundles for starting sessions; each takes one of the device's one-time prekeys. */
  async bundles(devices: DeviceAddress[]): Promise<KeyBundleRecord[]> {
    if (devices.length > this.limits.maxLookupItems) throw badRequest(`at most ${this.limits.maxLookupItems} devices per request`);
    const unique = new Map(devices.map((device) => [`${device.accountId}:${device.deviceId}`, device]));
    return this.store.takeKeyBundles([...unique.values()]);
  }

  // ---- The signed device list (SPEC.md §5.7) -----------------------------------------------

  /**
   * Accepts a new list from the account's primary device. Devices it leaves
   * out are revoked; a device it adds must be the one `approve_request_id`
   * names, which is then created.
   */
  async publish(address: DeviceAddress, message: DeviceListPublish): Promise<void> {
    if (address.deviceId !== (await this.store.primaryDeviceId(address.accountId))) throw forbidden("only the primary device publishes the device list");
    const signed = message.signed;
    if (!signed) throw badRequest("the signed list is missing");
    const accountKey = await this.store.signingKey(address);
    if (!accountKey) throw forbidden("this device was revoked");
    if (!verifyEd25519(accountKey, deviceListTranscript(signed.list), signed.signature)) throw badRequest("the list's signature doesn't verify with the account key");
    let list: DeviceList;
    try {
      list = fromBinary(DeviceListSchema, signed.list);
    } catch {
      throw badRequest("the list isn't a DeviceList");
    }
    if (list.accountId !== address.accountId) throw badRequest("the list is for another account");
    if (list.devices.length > this.limits.maxDevices) throw badRequest(`at most ${this.limits.maxDevices} devices per account`);
    const listed = new Set<number>();
    for (const entry of list.devices) {
      if (entry.deviceId <= 0 || entry.signingKey.length !== 32) throw badRequest("each entry needs a device id and a 32-byte key");
      if (listed.has(entry.deviceId)) throw badRequest(`device ${entry.deviceId} appears twice`);
      listed.add(entry.deviceId);
    }
    const publisher = list.devices.find((entry) => entry.deviceId === address.deviceId);
    if (!publisher || !bytesEqual(publisher.signingKey, accountKey)) throw badRequest("the primary device stays on the list, with its key");

    const { accountId } = address;
    const revoked: number[] = [];
    await this.store.transaction(async (client) => {
      const current = await this.store.lockDeviceList(client, accountId);
      if (current && list.version <= current.version) {
        throw new RequestError(ProtocolError_Code.BAD_REQUEST, `the version must be above ${current.version}`);
      }
      if (list.version <= 0) throw badRequest("versions start at 1");
      let approved: LinkRequestRecord | null = null;
      if (message.approveRequestId) {
        approved = await this.store.linkRequest(message.approveRequestId, client, true);
        if (!approved || approved.accountId !== accountId) throw new RequestError(ProtocolError_Code.NOT_FOUND, "no such link request");
        if (approved.approvedAt) throw badRequest("that link request was already approved");
        if (approved.expiresAt.getTime() < Date.now()) throw badRequest("that link request expired: link the device again");
        if (!listed.has(approved.deviceId)) throw badRequest(`the approved device (${approved.deviceId}) isn't on the list`);
      }
      const devices = await this.store.lockAllDevices(client, accountId);
      const known = new Map(devices.map((device) => [device.deviceId, device]));
      // Checked again under the lock: the account may have been recovered meanwhile.
      if (primaryDevice(devices.filter((device) => !device.revoked))?.deviceId !== address.deviceId) throw forbidden("this device was revoked");
      for (const entry of list.devices) {
        const device = known.get(entry.deviceId);
        if (device && !device.revoked) {
          if (!bytesEqual(device.signingKey, entry.signingKey)) throw badRequest(`device ${entry.deviceId}'s key can't change`);
        } else if (approved && entry.deviceId === approved.deviceId) {
          if (!bytesEqual(entry.signingKey, approved.signingKey)) throw badRequest("the new device's key doesn't match its link request");
        } else {
          throw badRequest(device ? `device ${entry.deviceId} was revoked, and ids aren't reused` : `device ${entry.deviceId} isn't linked to this account`);
        }
      }
      for (const device of devices) if (!device.revoked && !listed.has(device.deviceId)) revoked.push(device.deviceId);
      await this.store.revokeDevices(client, accountId, revoked);
      if (approved) {
        const address = { accountId, deviceId: approved.deviceId };
        await this.store.insertDevice(client, address, approved.signingKey, approved.name);
        await this.store.installPrekeys(client, address, prekeysOf(fromBinary(KeysUploadSchema, approved.prekeys)));
        await this.store.markLinkApproved(client, approved.id);
      }
      await this.store.saveDeviceList(client, accountId, { version: list.version, list: signed.list, signature: signed.signature });
    });
    if (message.approveRequestId) this.log(`[keys] account ${accountId} linked a device (list v${list.version})`);
    for (const deviceId of revoked) {
      this.log(`[keys] account ${accountId} revoked device ${deviceId} (list v${list.version})`);
      this.bus.revoke({ accountId, deviceId });
    }
  }

  // ---- Linking (SPEC.md §5.8) --------------------------------------------------------------

  async createLinkCode(address: DeviceAddress): Promise<{ code: string; expiresMs: bigint }> {
    if (address.deviceId !== (await this.store.primaryDeviceId(address.accountId))) throw forbidden("only the primary device can link devices");
    const bytes = randomBytes(CODE_LENGTH);
    const code = Array.from(bytes, (byte) => CODE_ALPHABET[byte & 31]).join(""); // 256 is a multiple of 32: uniform
    const expiresAt = new Date(Date.now() + this.limits.linkCodeTtlMs);
    await this.store.createLinkCode(address.accountId, sha256(code), expiresAt);
    return { code: `${code.slice(0, 5)}-${code.slice(5)}`, expiresMs: BigInt(expiresAt.getTime()) };
  }

  /** The key of this account's backups (SPEC.md §5.11), made the first time a device asks. */
  async backupKey(address: DeviceAddress): Promise<Uint8Array> {
    return this.store.backupKey(address.accountId, randomBytes(32));
  }

  /**
   * A new device redeems a link code: the request is recorded and the primary
   * device gets it in its inbox. Null if the code is unknown, used, or expired.
   */
  async requestLink(request: { code: string; signingKey: Uint8Array; name: string; prekeys: PrekeyUpload }): Promise<{ requestId: string } | null> {
    const id = randomUUID();
    const expiresAt = new Date(Date.now() + this.limits.linkRequestTtlMs);
    const placed = await this.store.transaction(async (client) => {
      const accountId = await this.store.redeemLinkCode(client, sha256(normalizeLinkCode(request.code)));
      if (accountId === null) return null;
      const prekeys = toBinary(KeysUploadSchema, create(KeysUploadSchema, request.prekeys));
      const deviceId = await this.store.createLinkRequest(client, { id, accountId, signingKey: request.signingKey, name: request.name, prekeys, expiresAt });
      const envelope = encodeEnvelope({
        msgId: uuidv7(),
        senderAccount: accountId,
        serverTimeMs: BigInt(Date.now()),
        kind: Kind.SYSTEM,
        body: {
          case: "linkRequest",
          value: { requestId: id, signingKey: request.signingKey, name: request.name, expiresMs: BigInt(expiresAt.getTime()), deviceId },
        },
      });
      const primary = await this.store.primaryDeviceId(accountId, client);
      return primary === null ? null : this.store.appendToInboxes(client, [{ accountId, deviceId: primary, envelope }], this.limits.inboxTtlMs);
    });
    if (!placed) return null;
    this.bus.notify(placed);
    return { requestId: id };
  }

  /** Where a link request stands, or null if there's no such request (or it expired). */
  async linkStatus(id: string): Promise<LinkStatus | null> {
    const request = await this.store.linkRequest(id);
    if (!request || request.expiresAt.getTime() < Date.now()) return null;
    if (!request.approvedAt) return { status: "pending" };
    const username = await this.store.username(request.accountId);
    return { status: "approved", accountId: request.accountId, deviceId: request.deviceId, username: username ?? "" };
  }

  // ---- Recovery (SPEC.md §5.10) ------------------------------------------------------------

  /**
   * The code was right: the account moves to the recovering device, and every
   * device it had is disconnected. Null if the recovery is gone.
   */
  async recover(recovery: Recovery, prekeys: PrekeyUpload): Promise<{ accountId: bigint; deviceId: number; username: string } | null> {
    const done = await this.store.completeRecovery(recovery, prekeys);
    if (!done) return null;
    const { address, username, revoked } = done;
    this.log(`[keys] account ${address.accountId} was recovered as device ${address.deviceId}; revoked device ${revoked.join(", ") || "none"}`);
    for (const deviceId of revoked) this.bus.revoke({ accountId: address.accountId, deviceId });
    return { ...address, username };
  }
}
