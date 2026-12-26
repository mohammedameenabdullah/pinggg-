/**
 * End-to-end encryption for one device (protocol/SPEC.md §5.7, §5.8): the keys
 * it holds, which other devices it trusts, and turning message content into
 * ciphertext and back. Everything the server stores or forwards for a message
 * comes out of this module already encrypted.
 *
 * Trust rules:
 * - An account's key (its primary device's identity key) is pinned the first
 *   time it's seen. If the server later reports a different one, sending to
 *   that account stops until the user compares safety numbers and accepts.
 * - A device is encrypted to only if it's on a device list signed by the
 *   account key. A device the server lists but the account didn't sign blocks
 *   the send instead (fail closed): that's how a server would add a "ghost"
 *   device to read along.
 * - A key bundle from the server is used only if its identity key matches the
 *   signed list, and its prekey signature verifies.
 */
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ContentSchema, devicesHash, FrameType, primaryDevice, type DecodedFrame, type Envelope, type PayloadInit, type PayloadOf } from "@network-chat/protocol";
import { createSignedPrekey, deviceFingerprint, pad, safetyNumber, signDeviceList, unpad, verifyDeviceList } from "./crypto/misc.js";
import { concat, hex, text, u32, u64, unhex, x25519KeyPair, type Bytes } from "./crypto/primitives.js";
import { distributionOf, groupDecrypt, groupEncrypt, installSenderKey, newSenderKey, senderKeyIdOf, type OwnSenderKey, type PeerSenderKey } from "./crypto/senderKeys.js";
import { decryptPairwise, emptySessions, encryptPairwise, startSession, type DeviceSessions, type OwnPrekeys } from "./crypto/sessions.js";
import type { Identity } from "./identity.js";

/** One-time prekeys uploaded at a time, and the count below which more are uploaded. */
export const PREKEY_BATCH = 100;
const PREKEY_LOW_WATER = 25;
/** One-time prekey secrets kept locally (some are fetched by senders who never send). */
const MAX_LOCAL_PREKEYS = 2_000;
const SIGNED_PREKEY_MAX_AGE_MS = 7 * 86_400_000;
const KEPT_SIGNED_PREKEYS = 3;
const LOOKUP_BATCH = 64;

const LABEL_MESSAGE = "ncp/2 message";
const LABEL_SENDER_KEY = "ncp/2 sender key distribution";

// ---- Persistent state (plain JSON: hex strings) -----------------------------------------------

export interface SignedPrekeyState {
  keyId: number;
  secretKey: string;
  publicKey: string;
  signature: string;
  createdMs: number;
}

export interface DeviceListState {
  /** 0: no list published, so only the primary device is trusted. */
  version: number;
  accountKey: string;
  /** device id → identity key: the devices the account key signed. */
  devices: Record<string, string>;
  /** What the server lists. Any id here that isn't in `devices` is unverified. */
  serverIds: number[];
}

export interface LinkRequestState {
  requestId: string;
  deviceId: number;
  signingKey: string;
  name: string;
  expiresMs: number;
}

export interface CryptoState {
  signedPrekeys: SignedPrekeyState[];
  /** key id → X25519 secret */
  oneTimePrekeys: Record<string, string>;
  nextPrekeyId: number;
  nextSignedPrekeyId: number;
  /** account id → pinned account key, and a different one the server has reported since, if any */
  identities: Record<string, { pinned: string; seen?: string }>;
  deviceLists: Record<string, DeviceListState>;
  /** "account:device" → pairwise sessions with that device */
  sessions: Record<string, DeviceSessions>;
  /** conversation id → this device's sender key for that group */
  ownSenderKeys: Record<string, OwnSenderKey>;
  /** "conversation:account:device" → that member device's sender key */
  peerSenderKeys: Record<string, PeerSenderKey>;
  /** Primary device only: devices asking to be linked. */
  linkRequests: LinkRequestState[];
  /** Primary device only: device id → the name it asked to be linked with. */
  deviceNames?: Record<string, string>;
}

export const emptyCryptoState = (): CryptoState => ({
  signedPrekeys: [],
  oneTimePrekeys: {},
  nextPrekeyId: 1,
  nextSignedPrekeyId: 1,
  identities: {},
  deviceLists: {},
  sessions: {},
  ownSenderKeys: {},
  peerSenderKeys: {},
  linkRequests: [],
});

/** The prekeys a device creates before it has an account (registration, linking), uploaded over HTTPS. */
export interface SeedKeys {
  signedPrekey: SignedPrekeyState;
  oneTimePrekeys: Record<string, string>;
  nextPrekeyId: number;
}

const b64 = (bytes: Bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Seed prekeys, and their public halves in the HTTP API's JSON form (SPEC.md §11). */
export function createSeedKeys(identitySecret: Bytes, count = PREKEY_BATCH) {
  const signed = createSignedPrekey(1, identitySecret);
  const oneTime: Record<string, string> = {};
  const publicOneTime: { key_id: number; public_key: string }[] = [];
  for (let keyId = 1; keyId <= count; keyId++) {
    const pair = x25519KeyPair();
    oneTime[keyId] = hex(pair.secretKey);
    publicOneTime.push({ key_id: keyId, public_key: b64(pair.publicKey) });
  }
  const seed: SeedKeys = {
    signedPrekey: { keyId: 1, secretKey: hex(signed.secretKey), publicKey: hex(signed.publicKey), signature: hex(signed.signature), createdMs: Date.now() },
    oneTimePrekeys: oneTime,
    nextPrekeyId: count + 1,
  };
  const json = { signed_prekey: { key_id: 1, public_key: b64(signed.publicKey), signature: b64(signed.signature) }, one_time_prekeys: publicOneTime };
  return { seed, json };
}

// ---- Errors -------------------------------------------------------------------------------------

/** This message can't be sent as things stand, and retrying won't help: the user has to act. */
export class SendBlocked extends Error {
  name = "SendBlocked";
  constructor(
    message: string,
    readonly code: "SAFETY_NUMBER_CHANGED" | "UNSIGNED_DEVICE" | "NOT_A_MEMBER",
  ) {
    super(message);
  }
}

/** A recipient device can't be reached yet (no prekeys on the server): try again later. */
export class NotReady extends Error {
  name = "NotReady";
}

/** A received message that this device can't decrypt or can't trust. */
export class Undecryptable extends Error {
  name = "Undecryptable";
}

// ---- Helpers ------------------------------------------------------------------------------------

interface Address {
  accountId: bigint;
  deviceId: number;
}

const slot = (address: Address) => `${address.accountId}:${address.deviceId}`;

/**
 * Associated data for a pairwise ciphertext: who it's from and to (addresses
 * and identity keys), and which message it belongs to. Authenticated with the
 * ciphertext, so the server can't redirect it or move it to another message.
 */
const pairwiseAd = (label: string, senderKey: Bytes, receiverKey: Bytes, sender: Address, receiver: Address, conversationId: Bytes, msgId: Bytes) =>
  concat(text(label), Uint8Array.of(0), senderKey, receiverKey, u64(sender.accountId), u32(sender.deviceId), u64(receiver.accountId), u32(receiver.deviceId), conversationId, msgId);

const groupAd = (conversationId: Bytes, msgId: Bytes, sender: Address) =>
  concat(text("ncp/2 group"), Uint8Array.of(0), conversationId, msgId, u64(sender.accountId), u32(sender.deviceId));

export interface Rpc {
  request<T extends FrameType>(type: T, message: PayloadInit<T>): Promise<DecodedFrame>;
  expect<T extends FrameType>(frame: DecodedFrame, type: T): PayloadOf<T>;
  /** Persists the client state (the crypto state is part of it). */
  save(): Promise<void>;
  log(message: string): void;
}

export interface Hooks {
  /** The server reported a new account key for an account: sending to it is blocked until accepted. */
  keyChanged(accountId: bigint): void;
  /** Devices disappeared from an account's list: groups it's in should get new sender keys. */
  devicesRemoved(accountId: bigint): void;
  /** What to call an account in an explanation a person reads. */
  nameOf(accountId: bigint): string;
}

export interface OwnDevice {
  deviceId: number;
  /** Known for devices this one linked. */
  name?: string;
  fingerprint: string;
  /** Its key is the account key, and it signs the list. */
  primary: boolean;
  /** On the signed list. A device the server lists without it is unverified, and gets nothing. */
  verified: boolean;
  current: boolean;
}

// ---- The engine -----------------------------------------------------------------------------------

export class E2ee {
  readonly identityKey: Bytes;
  private readonly address: Address;

  constructor(
    private readonly identity: Identity,
    private readonly state: () => CryptoState,
    private readonly rpc: Rpc,
    private readonly hooks: Hooks,
  ) {
    this.identityKey = ed25519.getPublicKey(identity.secretKey);
    this.address = { accountId: identity.accountId, deviceId: identity.deviceId };
    // The primary device knows its own account key: nothing to learn from the server.
    if (identity.primary) this.state().identities[identity.accountId.toString()] ??= { pinned: hex(this.identityKey) };
  }

  // ---- Prekeys --------------------------------------------------------------------------------

  /** Adopts the prekeys created at registration or linking, once. */
  importSeed(seed: SeedKeys | undefined): void {
    const s = this.state();
    if (!seed || s.signedPrekeys.length) return;
    s.signedPrekeys.push(seed.signedPrekey);
    Object.assign(s.oneTimePrekeys, seed.oneTimePrekeys);
    s.nextPrekeyId = Math.max(s.nextPrekeyId, seed.nextPrekeyId);
    s.nextSignedPrekeyId = Math.max(s.nextSignedPrekeyId, seed.signedPrekey.keyId + 1);
  }

  /** After AUTH_OK: replaces an old signed prekey, and tops up one-time prekeys when the server runs low. */
  async replenish(serverCount: number): Promise<void> {
    const s = this.state();
    const upload: PayloadInit<typeof FrameType.KEYS_UPLOAD> = { oneTimePrekeys: [] };
    const current = s.signedPrekeys.at(-1);
    if (!current || Date.now() - current.createdMs > SIGNED_PREKEY_MAX_AGE_MS) {
      const keyId = s.nextSignedPrekeyId++;
      const created = createSignedPrekey(keyId, this.identity.secretKey);
      s.signedPrekeys.push({ keyId, secretKey: hex(created.secretKey), publicKey: hex(created.publicKey), signature: hex(created.signature), createdMs: Date.now() });
      s.signedPrekeys = s.signedPrekeys.slice(-KEPT_SIGNED_PREKEYS); // older ones stay a while for messages already on their way
      upload.signedPrekey = { keyId, publicKey: created.publicKey, signature: created.signature };
    }
    if (!current || serverCount < PREKEY_LOW_WATER) {
      for (let i = 0; i < PREKEY_BATCH; i++) {
        const keyId = s.nextPrekeyId++;
        const pair = x25519KeyPair();
        s.oneTimePrekeys[keyId] = hex(pair.secretKey);
        upload.oneTimePrekeys!.push({ keyId, publicKey: pair.publicKey });
      }
      const ids = Object.keys(s.oneTimePrekeys).map(Number).sort((a, b) => a - b);
      for (const id of ids.slice(0, Math.max(0, ids.length - MAX_LOCAL_PREKEYS))) delete s.oneTimePrekeys[id];
    }
    if (!upload.signedPrekey && !upload.oneTimePrekeys!.length) return;
    await this.rpc.save(); // the secret halves are stored before the public halves leave
    const status = this.rpc.expect(await this.rpc.request(FrameType.KEYS_UPLOAD, upload), FrameType.KEYS_STATUS);
    this.rpc.log(`uploaded prekeys: ${status.oneTimePrekeys} one-time prekeys on the server, signed prekey ${status.signedPrekeyId}`);
  }

  private readonly prekeys: OwnPrekeys = {
    signedPrekey: (keyId) => {
      const found = this.state().signedPrekeys.find((key) => key.keyId === keyId);
      return found ? { secretKey: unhex(found.secretKey), publicKey: unhex(found.publicKey) } : null;
    },
    oneTimePrekey: (keyId) => {
      const secret = this.state().oneTimePrekeys[keyId];
      return secret ? unhex(secret) : null;
    },
  };

  // ---- Device lists and identities --------------------------------------------------------------

  /** Fetches the accounts' device lists (all of them with `force`, else only those not cached) and verifies them. */
  async refreshDevices(accounts: bigint[], force = false): Promise<void> {
    const s = this.state();
    const wanted = [...new Set(accounts)].filter((account) => force || !s.deviceLists[account.toString()]);
    for (let i = 0; i < wanted.length; i += LOOKUP_BATCH) {
      const batch = wanted.slice(i, i + LOOKUP_BATCH);
      const reply = this.rpc.expect(await this.rpc.request(FrameType.DEVICES_GET, { accountIds: batch }), FrameType.DEVICES);
      const byAccount = new Map(reply.accounts.map((entry) => [entry.accountId, entry]));
      for (const account of batch) this.applyDevices(account, byAccount.get(account));
    }
  }

  private applyDevices(accountId: bigint, entry: PayloadOf<typeof FrameType.DEVICES>["accounts"][number] | undefined): void {
    const s = this.state();
    const id = accountId.toString();
    const previous = s.deviceLists[id];
    const serverIds = entry?.devices.map((device) => device.deviceId) ?? [];
    const primary = primaryDevice(entry?.devices ?? []);
    if (!primary) {
      s.deviceLists[id] = { version: previous?.version ?? 0, accountKey: previous?.accountKey ?? "", devices: {}, serverIds };
      return;
    }
    const accountKey = hex(primary.signingKey);
    this.checkIdentity(accountId, accountKey);

    let version = 0;
    let devices: Record<string, string> = { [primary.deviceId]: accountKey };
    if (entry!.signedList) {
      const list = verifyDeviceList(entry!.signedList, primary.signingKey, accountId);
      if (!list) this.rpc.log(`account ${id}: the device list's signature doesn't verify; trusting only its primary device`);
      else if (list.devices.find((device) => device.deviceId === primary.deviceId && hex(device.signingKey) === accountKey)) {
        version = list.version;
        devices = Object.fromEntries(list.devices.map((device) => [String(device.deviceId), hex(device.signingKey)]));
      }
    }
    // An older list than one already accepted under the same key would bring
    // back revoked devices: keep the newer one.
    if (previous && previous.accountKey === accountKey && version < previous.version) {
      this.rpc.log(`account ${id}: the server sent device list v${version}, older than v${previous.version}; keeping v${previous.version}`);
      s.deviceLists[id] = { ...previous, serverIds };
      return;
    }
    let removed = false;
    for (const [deviceId, key] of Object.entries(previous?.devices ?? {})) {
      if (devices[deviceId] === key) continue;
      removed = true; // gone, or a different key: its sessions and sender keys go too
      this.forgetDevice({ accountId, deviceId: Number(deviceId) });
    }
    s.deviceLists[id] = { version, accountKey, devices, serverIds };
    if (removed) this.hooks.devicesRemoved(accountId);
  }

  /** Trust on first use: pins the first account key seen; a different one later is reported once. */
  private checkIdentity(accountId: bigint, accountKey: string): void {
    const identities = this.state().identities;
    const id = accountId.toString();
    const known = identities[id];
    if (!known) {
      identities[id] = { pinned: accountKey };
    } else if (known.pinned === accountKey) {
      delete known.seen;
    } else if (known.seen !== accountKey) {
      known.seen = accountKey;
      for (const deviceId of Object.keys(this.state().deviceLists[id]?.devices ?? {})) this.forgetDevice({ accountId, deviceId: Number(deviceId) });
      this.hooks.keyChanged(accountId);
    }
  }

  private forgetDevice(address: Address): void {
    const s = this.state();
    delete s.sessions[slot(address)];
    for (const key of Object.keys(s.peerSenderKeys)) if (key.endsWith(`:${slot(address)}`)) delete s.peerSenderKeys[key];
    for (const own of Object.values(s.ownSenderKeys)) own.distributedTo = own.distributedTo.filter((target) => target !== slot(address));
  }

  /** The identity key of a device on its account's signed list; refreshes the list once if the device is new. */
  private async verifiedKey(address: Address): Promise<Bytes> {
    const id = address.accountId.toString();
    let key = this.state().deviceLists[id]?.devices[address.deviceId];
    if (!key) {
      await this.refreshDevices([address.accountId], true);
      key = this.state().deviceLists[id]?.devices[address.deviceId];
    }
    if (!key) throw new Undecryptable(`device ${address.deviceId} isn't on account ${id}'s signed device list`);
    return unhex(key);
  }

  /** Throws SendBlocked if this account can't be encrypted to now. */
  private checkSendable(accountId: bigint): void {
    const id = accountId.toString();
    if (this.state().identities[id]?.seen) throw new SendBlocked(`${this.hooks.nameOf(accountId)}'s safety number changed: compare it, then accept the change`, "SAFETY_NUMBER_CHANGED");
    const list = this.state().deviceLists[id];
    const unverified = (list?.serverIds ?? []).filter((deviceId) => !list!.devices[deviceId]);
    if (unverified.length) {
      throw new SendBlocked(`the server lists device ${unverified.join(", ")} for ${this.hooks.nameOf(accountId)}, but their primary device didn't sign it: not sending`, "UNSIGNED_DEVICE");
    }
  }

  /** Devices of an account that messages go to: signed by the account and listed by the server. */
  private targetsOf(accountId: bigint): Address[] {
    const list = this.state().deviceLists[accountId.toString()];
    if (!list) return [];
    return list.serverIds.filter((deviceId) => list.devices[deviceId]).map((deviceId) => ({ accountId, deviceId }));
  }

  // ---- Sessions ---------------------------------------------------------------------------------------

  /** Starts sessions (X3DH) with any of these devices that don't have one, from verified key bundles. */
  private async ensureSessions(devices: Address[]): Promise<void> {
    const s = this.state();
    const missing = devices.filter((device) => !s.sessions[slot(device)]?.current);
    for (let i = 0; i < missing.length; i += LOOKUP_BATCH) {
      const batch = missing.slice(i, i + LOOKUP_BATCH);
      const reply = this.rpc.expect(await this.rpc.request(FrameType.KEYS_GET, { devices: batch }), FrameType.KEY_BUNDLES);
      for (const bundle of reply.bundles) {
        const address = { accountId: bundle.accountId, deviceId: bundle.deviceId };
        const expected = s.deviceLists[address.accountId.toString()]?.devices[address.deviceId];
        if (!expected || expected !== hex(bundle.identityKey) || !bundle.signedPrekey) {
          this.rpc.log(`ignored a key bundle for ${slot(address)}: its identity key isn't the one on the signed device list`);
          continue;
        }
        try {
          startSession((s.sessions[slot(address)] ??= emptySessions()), this.identity.secretKey, {
            identityKey: bundle.identityKey,
            signedPrekey: bundle.signedPrekey,
            oneTimePrekey: bundle.oneTimePrekey,
          });
        } catch (error) {
          this.rpc.log(`ignored a key bundle for ${slot(address)}: ${(error as Error).message}`);
        }
      }
    }
    const still = devices.filter((device) => !s.sessions[slot(device)]?.current);
    if (still.length) throw new NotReady(`no usable keys yet for device ${still.map(slot).join(", ")}`);
  }

  private seal(target: Address, content: Bytes, conversationId: Bytes, msgId: Bytes, label: string): Bytes {
    const theirKey = unhex(this.state().deviceLists[target.accountId.toString()]!.devices[target.deviceId]);
    const ad = pairwiseAd(label, this.identityKey, theirKey, this.address, target, conversationId, msgId);
    return encryptPairwise(this.state().sessions[slot(target)], pad(content), ad);
  }

  // ---- Encrypting -----------------------------------------------------------------------------------

  /**
   * A direct message: one ciphertext per device of the peer, plus a copy for
   * each of this account's other devices (`syncContent`).
   */
  async encryptDirect(peer: bigint, conversationId: Bytes, msgId: Bytes, content: Bytes, syncContent: Bytes, refresh: boolean) {
    const me = this.identity.accountId;
    await this.refreshDevices([peer, me], refresh);
    this.checkSendable(peer);
    this.checkSendable(me);
    const targets = [
      ...this.targetsOf(peer).map((address) => ({ address, content })),
      ...this.targetsOf(me)
        .filter((address) => address.deviceId !== this.address.deviceId)
        .map((address) => ({ address, content: syncContent })),
    ];
    if (!this.targetsOf(peer).length) throw new NotReady(`account ${peer} has no devices to send to`);
    await this.ensureSessions(targets.map((target) => target.address));
    return targets.map(({ address, content }) => ({ ...address, ciphertext: this.seal(address, content, conversationId, msgId, LABEL_MESSAGE) }));
  }

  /**
   * A group message: one ciphertext under this device's sender key for the
   * group, plus that key, pairwise-encrypted, for member devices that don't
   * have it yet. `accepted` marks them as having it once the server takes the message.
   */
  async encryptGroup(conversationId: Bytes, msgId: Bytes, members: bigint[], content: Bytes, refresh: boolean) {
    const accounts = [...new Set([...members, this.identity.accountId])];
    await this.refreshDevices(accounts, refresh);
    for (const account of accounts) this.checkSendable(account);
    const targets = accounts.flatMap((account) => this.targetsOf(account)).filter((address) => slot(address) !== slot(this.address));
    const own = (this.state().ownSenderKeys[hex(conversationId)] ??= newSenderKey());
    const needed = targets.filter((target) => !own.distributedTo.includes(slot(target)));
    await this.ensureSessions(needed);
    const distribution = distributionOf(own); // before encrypting, so it covers this message
    const keyContent = toBinary(ContentSchema, create(ContentSchema, { body: { case: "senderKey", value: { conversationId, ...distribution } } }));
    const keyDistribution = needed.map((target) => ({ ...target, ciphertext: this.seal(target, keyContent, conversationId, msgId, LABEL_SENDER_KEY) }));
    const shared = groupEncrypt(own, pad(content), groupAd(conversationId, msgId, this.address));
    return {
      shared,
      devicesHash: devicesHash(targets),
      keyDistribution,
      accepted: () => {
        for (const target of needed) if (!own.distributedTo.includes(slot(target))) own.distributedTo.push(slot(target));
      },
    };
  }

  /** Called when someone leaves or is removed: the next message gets a new key, which they won't be given. */
  rotateSenderKey(conversationId: string): void {
    delete this.state().ownSenderKeys[conversationId];
  }

  /** This device left the group: its keys for it are no use any more. */
  forgetGroup(conversationId: string): void {
    const s = this.state();
    delete s.ownSenderKeys[conversationId];
    for (const key of Object.keys(s.peerSenderKeys)) if (key.startsWith(`${conversationId}:`)) delete s.peerSenderKeys[key];
  }

  // ---- Decrypting ----------------------------------------------------------------------------------------

  /** A pairwise ciphertext from the envelope's sender device. Returns the content bytes. */
  async decryptDirect(envelope: Envelope, bytes: Bytes, label = LABEL_MESSAGE): Promise<Bytes> {
    const sender = { accountId: envelope.senderAccount, deviceId: envelope.senderDevice };
    const theirKey = await this.verifiedKey(sender);
    const s = this.state();
    const sessions = s.sessions[slot(sender)] ?? emptySessions();
    const ad = pairwiseAd(label, theirKey, this.identityKey, sender, this.address, envelope.conversationId, envelope.msgId);
    let result;
    try {
      result = decryptPairwise(sessions, this.identity.secretKey, this.prekeys, theirKey, bytes, ad);
    } catch (error) {
      throw new Undecryptable((error as Error).message);
    }
    s.sessions[slot(sender)] = sessions;
    if (result.usedOneTimePrekey) delete s.oneTimePrekeys[result.usedOneTimePrekey];
    return unpad(result.plaintext);
  }

  /** A group message: installs a key distribution if one came with it, then decrypts with the sender's key. */
  async decryptGroup(envelope: Envelope, shared: Bytes): Promise<Bytes> {
    const sender = { accountId: envelope.senderAccount, deviceId: envelope.senderDevice };
    const s = this.state();
    const keySlot = `${hex(envelope.conversationId)}:${slot(sender)}`;
    if (envelope.keyDistribution.length) {
      try {
        const content = fromBinary(ContentSchema, await this.decryptDirect(envelope, envelope.keyDistribution, LABEL_SENDER_KEY));
        if (content.body.case !== "senderKey" || hex(content.body.value.conversationId) !== hex(envelope.conversationId)) throw new Error("not a key for this group");
        const distribution = content.body.value;
        if (s.peerSenderKeys[keySlot]?.keyId !== distribution.keyId) s.peerSenderKeys[keySlot] = installSenderKey(distribution);
      } catch (error) {
        this.rpc.log(`couldn't use the key that came with a group message from ${slot(sender)}: ${(error as Error).message}`);
      }
    }
    let keyId: number;
    try {
      keyId = senderKeyIdOf(shared);
    } catch {
      throw new Undecryptable("not a group message");
    }
    const peer = s.peerSenderKeys[keySlot];
    if (!peer || peer.keyId !== keyId) throw new Undecryptable("this device doesn't have the sender's key for this group message");
    try {
      return unpad(groupDecrypt(peer, shared, groupAd(envelope.conversationId, envelope.msgId, sender)));
    } catch (error) {
      throw new Undecryptable((error as Error).message);
    }
  }

  // ---- Safety numbers --------------------------------------------------------------------------------------

  private ownAccountKey(): string | undefined {
    return this.state().identities[this.identity.accountId.toString()]?.pinned;
  }

  /** The 60-digit number both people see for their two account keys, fetching keys not known yet. Null if a key is missing. */
  async safetyNumber(peer: bigint, refresh = true): Promise<string | null> {
    await this.refreshDevices([peer, this.identity.accountId], refresh);
    const mine = this.ownAccountKey();
    const known = this.state().identities[peer.toString()];
    const theirs = known?.seen ?? known?.pinned;
    if (!mine || !theirs) return null;
    return safetyNumber({ accountId: this.identity.accountId, accountKey: unhex(mine) }, { accountId: peer, accountKey: unhex(theirs) });
  }

  keyChanged(peer: bigint): boolean {
    return Boolean(this.state().identities[peer.toString()]?.seen);
  }

  /** The user compared the new safety number and accepts it: sending resumes. */
  acceptKeyChange(peer: bigint): void {
    const known = this.state().identities[peer.toString()];
    if (known?.seen) {
      known.pinned = known.seen;
      delete known.seen;
    }
  }

  // ---- This account's devices (SPEC.md §5.8) ----------------------------------------------------------

  async ownDevices(): Promise<OwnDevice[]> {
    const me = this.identity.accountId;
    await this.refreshDevices([me], true);
    const list = this.state().deviceLists[me.toString()]!;
    const ids = [...new Set([...Object.keys(list.devices).map(Number), ...list.serverIds])].sort((a, b) => a - b);
    const primary = Math.min(...Object.keys(list.devices).map(Number));
    return ids.map((deviceId) => ({
      deviceId,
      name: this.state().deviceNames?.[deviceId],
      primary: deviceId === primary,
      fingerprint: list.devices[deviceId] ? deviceFingerprint(unhex(list.devices[deviceId])) : "",
      verified: Boolean(list.devices[deviceId]),
      current: deviceId === this.identity.deviceId,
    }));
  }

  async createLinkCode(): Promise<{ code: string; expiresMs: number }> {
    const reply = this.rpc.expect(await this.rpc.request(FrameType.LINK_CREATE, {}), FrameType.LINK_CODE);
    return { code: reply.code, expiresMs: Number(reply.expiresMs) };
  }

  /** Records a link request from the primary's inbox. Returns it, with the fingerprint to compare. */
  addLinkRequest(request: Extract<Envelope["body"], { case: "linkRequest" }>["value"]): LinkRequestState & { fingerprint: string } {
    const s = this.state();
    const entry: LinkRequestState = {
      requestId: request.requestId,
      deviceId: request.deviceId,
      signingKey: hex(request.signingKey),
      name: request.name,
      expiresMs: Number(request.expiresMs),
    };
    s.linkRequests = [...s.linkRequests.filter((r) => r.expiresMs > Date.now() && r.requestId !== entry.requestId), entry];
    return { ...entry, fingerprint: deviceFingerprint(request.signingKey) };
  }

  linkRequests(): (LinkRequestState & { fingerprint: string })[] {
    return this.state()
      .linkRequests.filter((request) => request.expiresMs > Date.now())
      .map((request) => ({ ...request, fingerprint: deviceFingerprint(unhex(request.signingKey)) }));
  }

  /** Signs and publishes this account's device list with `change` applied (primary device only). */
  private async publishList(change: (devices: Map<number, string>) => void, approveRequestId = ""): Promise<void> {
    if (!this.identity.primary) throw new Error("only the primary device can change the account's devices");
    const me = this.identity.accountId;
    await this.refreshDevices([me], true);
    const list = this.state().deviceLists[me.toString()]!;
    const devices = new Map(Object.entries(list.devices).map(([deviceId, key]) => [Number(deviceId), key]));
    change(devices);
    const signed = signDeviceList(
      { accountId: me, version: list.version + 1, devices: [...devices].sort(([a], [b]) => a - b).map(([deviceId, key]) => ({ deviceId, signingKey: unhex(key) })) },
      this.identity.secretKey,
    );
    this.rpc.expect(await this.rpc.request(FrameType.DEVICE_LIST_PUBLISH, { signed, approveRequestId }), FrameType.OK);
    await this.refreshDevices([me], true);
  }

  /** Approves a link request: the new device goes on the signed list and can connect. */
  async approveLink(requestId: string): Promise<void> {
    const request = this.linkRequests().find((r) => r.requestId === requestId);
    if (!request) throw new Error("no such link request (or it expired)");
    await this.publishList((devices) => devices.set(request.deviceId, request.signingKey), requestId);
    const s = this.state();
    s.linkRequests = s.linkRequests.filter((r) => r.requestId !== requestId);
    s.deviceNames = { ...s.deviceNames, [request.deviceId]: request.name };
  }

  /** Removes a device from the account (or a device the server lists that the account never signed). */
  async revokeDevice(deviceId: number): Promise<void> {
    if (deviceId === this.identity.deviceId) throw new Error("the primary device can't be removed");
    await this.publishList((devices) => devices.delete(deviceId));
    delete this.state().deviceNames?.[deviceId];
    // The removed device knew this device's sender keys: start new ones.
    this.state().ownSenderKeys = {};
  }
}
