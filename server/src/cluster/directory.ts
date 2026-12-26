/**
 * The session registry and the bus between nodes (protocol/SPEC.md §14.2): which
 * gateway holds which device, kept in the key-value store so every node can see
 * it, and the pub/sub channels nodes use to reach one another.
 *
 *   ncp:reg:{account}        hash     "{device}:{instance}:{conn}" → registered-at; one field per connection
 *   ncp:gwacct:{instance}    set      accounts with sessions on that gateway
 *   ncp:gwgrace:{instance}   set      accounts in an offline grace period run by that gateway
 *   ncp:grace:{account}      set      tokens of the grace periods running for the account
 *   ncp:pv:{account}         counter  presence version: puts online/offline announcements in order
 *
 *   ncp:gw:{instance}        channel  to one gateway: delivery hints, typing, revocations, replacements
 *   ncp:presence:{account}   channel  the account's online/offline changes, for gateways with a watcher
 *   ncp:cluster              channel  membership (membership.ts) and presence revalidation
 *
 * Everything here is soft state. The inbox in PostgreSQL is the truth
 * (protocol/SPEC.md §5.3): a lost hint delays a delivery until the device's
 * next ack or reconnect, never loses it. If the store restarts and forgets it
 * all, each gateway writes its own registrations again ("resync").
 *
 * Fields are per connection, never per device, so a node only ever deletes
 * fields it wrote: a slow close can't remove the registration of the
 * connection that replaced it. Decisions that read and write (did the account
 * just come online? may it be announced offline?) are single MULTI/EXEC
 * blocks, so they're atomic without locks.
 */
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Kv, Reply } from "@network-chat/kv";
import { toHex } from "@network-chat/protocol";
import type { DeviceAddress } from "../store.js";
import { CLUSTER_CHANNEL, type Membership } from "./membership.js";

export interface Registration {
  deviceId: number;
  instance: string;
  connId: number;
  field: string;
}

/** What gateways tell each other. Accounts travel as decimal strings (JSON has no 64-bit integers). */
export type GatewayMessage =
  /** Hint: new inbox entries for these "account:device"s. */
  | { t: "n"; d: string[] }
  /** Typing notice for every session of these accounts. */
  | { t: "t"; a: string[]; c: string; f: string; on: boolean }
  /** A device was revoked. */
  | { t: "r"; a: string; d: number }
  /** Connection `c` of a device was replaced by a newer one elsewhere. */
  | { t: "x"; a: string; d: number; c: number };

export interface PresenceChange {
  accountId: bigint;
  online: boolean;
  lastSeenMs: bigint;
  version: number;
}

export interface TypingNotice {
  conversationId: Uint8Array;
  accountId: bigint;
  active: boolean;
}

/** What routers (and the HTTP API) need to reach devices, wherever they're connected. */
export interface DeliveryBus {
  /** New inbox entries for these devices: tell their gateways to look. */
  notify(addresses: DeviceAddress[]): void;
  typing(accounts: bigint[], notice: TypingNotice): void;
  revoke(address: DeviceAddress): void;
  /** Group membership changed: gateways recheck these accounts' presence subscriptions. */
  revalidatePresence(accounts: bigint[]): void;
}

const regKey = (account: bigint | string) => `ncp:reg:${account}`;
const gwAccountsKey = (instance: string) => `ncp:gwacct:${instance}`;
const gwGraceKey = (instance: string) => `ncp:gwgrace:${instance}`;
const graceKey = (account: bigint | string) => `ncp:grace:${account}`;
const versionKey = (account: bigint | string) => `ncp:pv:${account}`;
const gatewayChannel = (instance: string) => `ncp:gw:${instance}`;
const PRESENCE_PREFIX = "ncp:presence:";
const presenceChannel = (account: bigint | string) => `${PRESENCE_PREFIX}${account}`;

function parseRegistrations(reply: Reply): Registration[] {
  const flat = Array.isArray(reply) ? (reply as string[]) : [];
  const out: Registration[] = [];
  for (let i = 0; i < flat.length; i += 2) {
    const field = flat[i];
    const [device, instance, conn] = field.split(":");
    if (instance === undefined || conn === undefined) continue;
    out.push({ deviceId: Number(device), instance, connId: Number(conn), field });
  }
  return out;
}

export interface DirectoryEvents {
  gateway: [GatewayMessage];
  presence: [PresenceChange];
  revalidate: [bigint[]];
  resync: [];
}

export class Directory extends EventEmitter<DirectoryEvents> implements DeliveryBus {
  readonly instance: string;

  constructor(
    private readonly kv: Kv,
    private readonly membership: Membership,
    private readonly isGateway: boolean,
    private readonly log: (message: string) => void,
  ) {
    super();
    this.instance = membership.self.id;
    kv.on("message", (channel, message) => this.received(channel, message));
    kv.on("resync", () => this.emit("resync"));
  }

  async start(): Promise<void> {
    if (this.isGateway) await this.kv.subscribe(gatewayChannel(this.instance));
  }

  /** Registrations of these accounts on gateways that aren't known to be dead. */
  private async registrations(accounts: bigint[]): Promise<Map<bigint, Registration[]>> {
    const unique = [...new Set(accounts)];
    const replies = await this.kv.pipeline(unique.map((account) => ["HGETALL", regKey(account)]));
    const out = new Map<bigint, Registration[]>();
    unique.forEach((account, i) => out.set(account, parseRegistrations(replies[i]).filter((r) => !this.membership.isDead(r.instance))));
    return out;
  }

  private live(registrations: Registration[]): Registration[] {
    return registrations.filter((r) => !this.membership.isDead(r.instance));
  }

  /** Publishes to gateways; messages for this node skip the store. */
  private async sendToGateways(messages: Map<string, GatewayMessage>): Promise<void> {
    const remote: string[][] = [];
    for (const [instance, message] of messages) {
      if (instance === this.instance) queueMicrotask(() => this.emit("gateway", message));
      else remote.push(["PUBLISH", gatewayChannel(instance), JSON.stringify(message)]);
    }
    if (remote.length) await this.kv.pipeline(remote);
  }

  private background(what: string, work: Promise<unknown>): void {
    work.catch((error: Error) => this.log(`[cluster] ${what} failed: ${error.message}`));
  }

  // ---- The router side: reaching devices ----------------------------------------------

  notify(addresses: DeviceAddress[]): void {
    if (addresses.length) this.background("delivery hint", this.notifyNow(addresses));
  }

  async notifyNow(addresses: DeviceAddress[]): Promise<void> {
    const wanted = new Map<bigint, Set<number>>();
    for (const { accountId, deviceId } of addresses) {
      const devices = wanted.get(accountId) ?? new Set<number>();
      devices.add(deviceId);
      wanted.set(accountId, devices);
    }
    const registrations = await this.registrations([...wanted.keys()]);
    const byGateway = new Map<string, string[]>();
    for (const [accountId, devices] of wanted) {
      for (const registration of registrations.get(accountId) ?? []) {
        if (!devices.has(registration.deviceId)) continue;
        const list = byGateway.get(registration.instance) ?? [];
        list.push(`${accountId}:${registration.deviceId}`);
        byGateway.set(registration.instance, list);
      }
    }
    await this.sendToGateways(new Map([...byGateway].map(([instance, d]) => [instance, { t: "n", d }])));
  }

  typing(accounts: bigint[], notice: TypingNotice): void {
    if (accounts.length === 0) return;
    this.background(
      "typing notice",
      this.registrations(accounts).then((registrations) => {
        const byGateway = new Map<string, Set<string>>();
        for (const [accountId, list] of registrations) {
          for (const { instance } of list) byGateway.set(instance, (byGateway.get(instance) ?? new Set()).add(String(accountId)));
        }
        const c = toHex(notice.conversationId);
        const f = String(notice.accountId);
        return this.sendToGateways(new Map([...byGateway].map(([instance, a]) => [instance, { t: "t", a: [...a], c, f, on: notice.active }])));
      }),
    );
  }

  revoke(address: DeviceAddress): void {
    this.background(
      "revocation",
      this.registrations([address.accountId]).then((registrations) => {
        const messages = new Map<string, GatewayMessage>();
        for (const r of registrations.get(address.accountId) ?? []) {
          if (r.deviceId === address.deviceId) messages.set(r.instance, { t: "r", a: String(address.accountId), d: address.deviceId });
        }
        return this.sendToGateways(messages);
      }),
    );
  }

  revalidatePresence(accounts: bigint[]): void {
    if (accounts.length === 0) return;
    this.background("presence revalidation", this.kv.command("PUBLISH", CLUSTER_CHANNEL, JSON.stringify({ t: "pv", a: accounts.map(String) })));
  }

  // ---- The gateway side: registrations ----------------------------------------------------

  /**
   * Records a connection as the device's current one. Returns whether the
   * account just came online (no live connection and no grace period running
   * before this one) and the presence version to announce it with. Older
   * connections of the same device are told they were replaced.
   */
  async register(address: DeviceAddress, connId: number): Promise<{ cameOnline: boolean; version: number }> {
    const field = `${address.deviceId}:${this.instance}:${connId}`;
    const [before, graces, , , version] = await this.kv.transaction([
      ["HGETALL", regKey(address.accountId)],
      ["SCARD", graceKey(address.accountId)],
      ["HSET", regKey(address.accountId), field, Date.now()],
      ["SADD", gwAccountsKey(this.instance), String(address.accountId)],
      ["INCR", versionKey(address.accountId)],
    ]);
    const all = parseRegistrations(before);
    const live = this.live(all);
    const stale = all.filter((r) => r.field !== field && (r.deviceId === address.deviceId || this.membership.isDead(r.instance)));
    if (stale.length) {
      await this.kv.command("HDEL", regKey(address.accountId), ...stale.map((r) => r.field));
      const elsewhere = new Map<string, GatewayMessage>();
      for (const r of stale) {
        // Same-gateway replacements were handled locally before this call.
        if (r.deviceId === address.deviceId && r.instance !== this.instance && !this.membership.isDead(r.instance)) {
          elsewhere.set(r.instance, { t: "x", a: String(address.accountId), d: r.deviceId, c: r.connId });
        }
      }
      await this.sendToGateways(elsewhere);
    }
    return { cameOnline: live.length === 0 && Number(graces) === 0, version: Number(version) };
  }

  /** Removes a connection's registration. Returns whether the account has no live connection left. */
  async unregister(address: DeviceAddress, connId: number, lastLocal: boolean): Promise<boolean> {
    const commands: string[][] = [
      ["HDEL", regKey(address.accountId), `${address.deviceId}:${this.instance}:${connId}`],
      ["HGETALL", regKey(address.accountId)],
    ];
    if (lastLocal) commands.push(["SREM", gwAccountsKey(this.instance), String(address.accountId)]);
    const replies = await this.kv.transaction(commands);
    return this.live(parseRegistrations(replies[1])).length === 0;
  }

  /** After the store came back: write this gateway's registrations again (they may be gone). */
  async reregister(connections: (DeviceAddress & { connId: number })[]): Promise<void> {
    const now = Date.now();
    const commands: string[][] = [];
    for (const c of connections) {
      commands.push(["HSET", regKey(c.accountId), `${c.deviceId}:${this.instance}:${c.connId}`, String(now)]);
      commands.push(["SADD", gwAccountsKey(this.instance), String(c.accountId)]);
    }
    for (let i = 0; i < commands.length; i += 5_000) await this.kv.pipeline(commands.slice(i, i + 5_000));
  }

  /** Ask this node's registry and presence to write their state again, as after a store outage. */
  requestResync(): void {
    this.emit("resync");
  }

  /**
   * After re-registering: tell watchers everywhere these accounts are online,
   * in case a janitor announced them offline while it took this gateway for
   * dead. Each gets a new version, so it orders after that announcement.
   */
  async announceOnline(accounts: bigint[]): Promise<void> {
    if (accounts.length === 0) return;
    const versions = (await this.kv.pipeline(accounts.map((accountId) => ["INCR", versionKey(accountId)]))) as number[];
    await this.kv.pipeline(accounts.map((accountId, i) => ["PUBLISH", presenceChannel(accountId), JSON.stringify({ on: true, ls: "0", v: Number(versions[i]) })]));
  }

  // ---- Presence -----------------------------------------------------------------------------

  async watchPresence(accounts: bigint[]): Promise<void> {
    if (accounts.length) await this.kv.subscribe(...accounts.map(presenceChannel));
  }

  unwatchPresence(accounts: bigint[]): void {
    if (accounts.length) this.background("presence unsubscribe", this.kv.unsubscribe(...accounts.map(presenceChannel)));
  }

  /**
   * Online now (a live connection, or a grace period still running) and the
   * current presence version. Read after subscribing to the accounts'
   * channels, so a change is either in this snapshot or in a later message,
   * never in neither; messages with a version up to this one are stale.
   */
  async presenceSnapshot(accounts: bigint[]): Promise<Map<bigint, { online: boolean; version: number }>> {
    const out = new Map<bigint, { online: boolean; version: number }>();
    if (accounts.length === 0) return out;
    const commands: string[][] = [];
    for (const account of accounts) commands.push(["HGETALL", regKey(account)], ["SCARD", graceKey(account)], ["GET", versionKey(account)]);
    const replies = await this.kv.transaction(commands);
    accounts.forEach((account, i) => {
      const [registrations, graces, version] = replies.slice(i * 3, i * 3 + 3);
      out.set(account, { online: this.live(parseRegistrations(registrations)).length > 0 || Number(graces) > 0, version: Number(version ?? 0) });
    });
    return out;
  }

  /** A grace period token, unique to this gateway and this period. */
  graceToken(): string {
    return `${this.instance}:${randomBytes(6).toString("hex")}`;
  }

  async startGrace(accountId: bigint, token: string, ttlMs: number): Promise<void> {
    await this.kv.transaction([
      ["SADD", graceKey(accountId), token],
      ["PEXPIRE", graceKey(accountId), ttlMs],
      ["SADD", gwGraceKey(this.instance), String(accountId)],
    ]);
  }

  /**
   * Ends a grace period. Returns whether the account should now be announced
   * offline: no live connection anywhere and no other grace period running
   * (someone who reconnected and left again on another gateway runs their own).
   */
  async endGrace(accountId: bigint, token: string): Promise<{ offline: boolean; version: number }> {
    const [, graces, registrations, version] = await this.kv.transaction([
      ["SREM", graceKey(accountId), token],
      ["SCARD", graceKey(accountId)],
      ["HGETALL", regKey(accountId)],
      ["INCR", versionKey(accountId)],
      ["SREM", gwGraceKey(this.instance), String(accountId)],
    ]);
    return { offline: Number(graces) === 0 && this.live(parseRegistrations(registrations)).length === 0, version: Number(version) };
  }

  async publishPresence(change: PresenceChange): Promise<void> {
    await this.kv.command("PUBLISH", presenceChannel(change.accountId), JSON.stringify({ on: change.online, ls: String(change.lastSeenMs), v: change.version }));
  }

  // ---- Cleaning up after a dead gateway -----------------------------------------------------

  /**
   * A node's lease expired. If it was a gateway, its registrations and grace
   * periods are still in the store, and its accounts may look online forever.
   * One surviving node (whoever takes the lock) removes them and announces the
   * accounts that are now offline. Returns those accounts, or null if another
   * node is already on it.
   */
  async cleanUpAfter(instance: string, announceOffline: (accountId: bigint, version: number) => Promise<void>): Promise<bigint[] | null> {
    const lock = await this.kv.command("SET", `ncp:janitor:${instance}`, this.instance, "PX", 60_000, "NX");
    if (lock !== "OK") return null;
    const [registered, grace] = (await this.kv.pipeline([
      ["SMEMBERS", gwAccountsKey(instance)],
      ["SMEMBERS", gwGraceKey(instance)],
    ])) as string[][];
    const accounts = [...new Set([...(registered ?? []), ...(grace ?? [])])].map(BigInt);
    const offline: bigint[] = [];
    for (const accountId of accounts) {
      const [registrations, tokens] = await this.kv.pipeline([
        ["HGETALL", regKey(accountId)],
        ["SMEMBERS", graceKey(accountId)],
      ]);
      const fields = parseRegistrations(registrations).filter((r) => r.instance === instance).map((r) => r.field);
      const theirs = ((tokens as string[]) ?? []).filter((token) => token.startsWith(`${instance}:`));
      const cleanup: string[][] = [];
      if (fields.length) cleanup.push(["HDEL", regKey(accountId), ...fields]);
      if (theirs.length) cleanup.push(["SREM", graceKey(accountId), ...theirs]);
      if (cleanup.length) await this.kv.pipeline(cleanup);
      const [rest, graces, version] = await this.kv.transaction([
        ["HGETALL", regKey(accountId)],
        ["SCARD", graceKey(accountId)],
        ["INCR", versionKey(accountId)],
      ]);
      if (this.live(parseRegistrations(rest)).length === 0 && Number(graces) === 0) {
        await announceOffline(accountId, Number(version));
        offline.push(accountId);
      }
    }
    await this.kv.pipeline([["DEL", gwAccountsKey(instance), gwGraceKey(instance)]]);
    return offline;
  }

  // ---- Incoming --------------------------------------------------------------------------------

  private received(channel: string, message: string): void {
    try {
      if (channel === gatewayChannel(this.instance)) {
        this.emit("gateway", JSON.parse(message) as GatewayMessage);
      } else if (channel.startsWith(PRESENCE_PREFIX)) {
        const { on, ls, v } = JSON.parse(message) as { on: boolean; ls: string; v: number };
        this.emit("presence", { accountId: BigInt(channel.slice(PRESENCE_PREFIX.length)), online: on, lastSeenMs: BigInt(ls), version: v });
      } else if (channel === CLUSTER_CHANNEL) {
        const parsed = JSON.parse(message) as { t?: string; a?: string[] };
        if (parsed.t === "pv" && parsed.a) this.emit("revalidate", parsed.a.map(BigInt));
      }
    } catch (error) {
      this.log(`[cluster] unreadable message on ${channel}: ${(error as Error).message}`);
    }
  }
}

/** A typing notice as it arrives at a gateway. */
export function typingNoticeOf(message: Extract<GatewayMessage, { t: "t" }>): TypingNotice {
  return { conversationId: new Uint8Array(Buffer.from(message.c, "hex")), accountId: BigInt(message.f), active: message.on };
}
