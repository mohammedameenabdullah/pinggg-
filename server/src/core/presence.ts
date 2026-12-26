/**
 * Presence by subscription (SPEC.md §6). A connection subscribes to the
 * accounts it's showing, and only those subscribers hear about changes, so a
 * connect or disconnect costs O(subscribers), however many accounts exist.
 *
 * Across a cluster, the gateway with a watcher subscribes to the watched
 * account's channel in the store, so a change is published once and reaches
 * exactly the gateways that care: pub/sub routing by interest, not broadcast.
 * Announcements carry a version from a counter in the store, taken in the same
 * atomic block as the decision to announce, so a gateway can tell a late
 * "offline" from a newer "online" and drop the stale one.
 *
 * Going offline is announced only after a grace period, so a page reload or a
 * Wi-Fi blip doesn't flash every subscriber offline and online again. The
 * period runs on the gateway where the last connection closed, but it's
 * recorded in the store, so reconnecting through any gateway cancels its
 * effect.
 */
import { FrameType } from "@network-chat/protocol";
import type { Directory, PresenceChange } from "../cluster/directory.js";
import type { Store } from "../store.js";

export interface PresenceState {
  accountId: bigint;
  online: boolean;
  lastSeenMs: bigint;
}

export interface PresenceSubscriber {
  readonly accountId: bigint;
  send(type: typeof FrameType.PRESENCE, message: PresenceState): void;
}

export class PresenceService {
  private readonly subscriptions = new Map<PresenceSubscriber, Set<bigint>>();
  private readonly watchers = new Map<bigint, Set<PresenceSubscriber>>();
  /** Newest version applied per watched account; anything older is stale. */
  private readonly versions = new Map<bigint, number>();
  private readonly graceTimers = new Map<bigint, { timer: NodeJS.Timeout; token: string }>();

  constructor(
    private readonly store: Store,
    private readonly directory: Directory,
    private readonly graceMs: number,
    private readonly log: (message: string) => void = () => {},
  ) {
    directory.on("presence", (change) => this.changed(change));
    directory.on("revalidate", (accounts) => void this.revalidate(accounts).catch((error: Error) => this.log(`[presence] revalidation failed: ${error.message}`)));
    directory.on("resync", () => void this.resync());
  }

  /**
   * Replaces a subscriber's set with the accounts it may see: those sharing a
   * conversation with it. Returns the current state of each, for the caller to
   * send after its OK (SPEC.md §6).
   */
  async subscribe(subscriber: PresenceSubscriber, accountIds: bigint[]): Promise<PresenceState[]> {
    const allowed = accountIds.length ? await this.store.sharedConversationAccounts(subscriber.accountId, accountIds) : [];
    const previous = this.subscriptions.get(subscriber) ?? new Set<bigint>();
    const set = new Set(allowed);
    for (const accountId of previous) if (!set.has(accountId)) this.unwatch(subscriber, accountId);
    this.subscriptions.set(subscriber, set);
    const fresh: bigint[] = [];
    for (const accountId of set) {
      if (previous.has(accountId)) continue;
      let watchers = this.watchers.get(accountId);
      if (!watchers) {
        watchers = new Set();
        this.watchers.set(accountId, watchers);
        fresh.push(accountId);
      }
      watchers.add(subscriber);
    }
    // Subscribe before reading the state: a change is then in the snapshot or in a later message.
    await this.directory.watchPresence(fresh);
    return this.states(allowed, false);
  }

  private async states(accountIds: bigint[], replaceVersions: boolean): Promise<PresenceState[]> {
    const snapshot = await this.directory.presenceSnapshot(accountIds);
    for (const [accountId, { version }] of snapshot) {
      if (!this.watchers.has(accountId)) continue;
      this.versions.set(accountId, replaceVersions ? version : Math.max(this.versions.get(accountId) ?? 0, version));
    }
    const offline = accountIds.filter((accountId) => !snapshot.get(accountId)?.online);
    const lastSeen = offline.length ? await this.store.lastSeen(offline) : new Map<bigint, Date | null>();
    return accountIds.map((accountId) => {
      const online = snapshot.get(accountId)?.online ?? false;
      return { accountId, online, lastSeenMs: online ? 0n : BigInt(lastSeen.get(accountId)?.getTime() ?? 0) };
    });
  }

  /**
   * Membership changed (someone was removed or left a group): drop any
   * subscription between these accounts and people they no longer share a
   * conversation with, so a removed member stops seeing who's online.
   */
  async revalidate(accountIds: bigint[]): Promise<void> {
    const affected = new Set(accountIds);
    for (const [subscriber, watched] of this.subscriptions) {
      if (watched.size === 0 || !(affected.has(subscriber.accountId) || [...watched].some((id) => affected.has(id)))) continue;
      const allowed = new Set(await this.store.sharedConversationAccounts(subscriber.accountId, [...watched]));
      for (const accountId of [...watched]) {
        if (allowed.has(accountId)) continue;
        watched.delete(accountId);
        this.unwatch(subscriber, accountId);
      }
    }
  }

  unsubscribe(subscriber: PresenceSubscriber): void {
    for (const accountId of this.subscriptions.get(subscriber) ?? []) this.unwatch(subscriber, accountId);
    this.subscriptions.delete(subscriber);
  }

  private unwatch(subscriber: PresenceSubscriber, accountId: bigint): void {
    const watchers = this.watchers.get(accountId);
    watchers?.delete(subscriber);
    if (watchers?.size !== 0) return;
    this.watchers.delete(accountId);
    this.versions.delete(accountId);
    this.directory.unwatchPresence([accountId]);
  }

  /** An announcement from any gateway. */
  private changed(change: PresenceChange): void {
    const applied = this.versions.get(change.accountId);
    if (applied === undefined || change.version <= applied) return; // not watched here, or older than what we showed
    this.versions.set(change.accountId, change.version);
    const state = { accountId: change.accountId, online: change.online, lastSeenMs: change.lastSeenMs };
    for (const subscriber of this.watchers.get(change.accountId) ?? []) subscriber.send(FrameType.PRESENCE, state);
  }

  /** A session of the account authenticated here; `registration` is what the shared registry said. */
  accountConnected(accountId: bigint, registration: { cameOnline: boolean; version: number }): void {
    const grace = this.graceTimers.get(accountId);
    if (grace) {
      // Back within this gateway's grace period: subscribers never saw it go offline.
      clearTimeout(grace.timer);
      this.graceTimers.delete(accountId);
      this.directory.endGrace(accountId, grace.token).catch(() => {});
    }
    if (registration.cameOnline) this.announce({ accountId, online: true, lastSeenMs: 0n, version: registration.version });
  }

  /** The account's last connection anywhere closed. Announced after the grace period unless it reconnects. */
  accountDisconnected(accountId: bigint): void {
    if (this.graceTimers.has(accountId)) return;
    const token = this.directory.graceToken();
    // Recorded with room to spare: the timer below ends it, the expiry only covers this gateway dying.
    this.directory.startGrace(accountId, token, this.graceMs * 2 + 5_000).catch((error: Error) => this.log(`[presence] grace period not recorded: ${error.message}`));
    const timer = setTimeout(() => void this.graceOver(accountId, token), this.graceMs);
    timer.unref();
    this.graceTimers.set(accountId, { timer, token });
  }

  private async graceOver(accountId: bigint, token: string): Promise<void> {
    if (this.graceTimers.get(accountId)?.token !== token) return;
    this.graceTimers.delete(accountId);
    try {
      const { offline, version } = await this.directory.endGrace(accountId, token);
      if (!offline) return;
      await this.announceOffline(accountId, version);
    } catch (error) {
      this.log(`[presence] offline not announced for ${accountId}: ${(error as Error).message}`);
    }
  }

  /** Saves "last seen" and tells watchers everywhere (also used for accounts of a dead gateway). */
  async announceOffline(accountId: bigint, version: number): Promise<void> {
    const at = new Date();
    this.store.setLastSeen(accountId, at).catch((error: Error) => this.log(`[presence] last seen not saved: ${error.message}`));
    this.announce({ accountId, online: false, lastSeenMs: BigInt(at.getTime()), version });
  }

  private announce(change: PresenceChange): void {
    this.directory.publishPresence(change).catch((error: Error) => this.log(`[presence] announcement lost: ${(error as Error).message}`));
  }

  /**
   * The store came back. Announcements made meanwhile are lost, and if it
   * restarted, its version counters started again from zero: take fresh
   * snapshots and send watchers the current state.
   */
  private async resync(): Promise<void> {
    const watched = [...this.watchers.keys()];
    if (watched.length === 0) return;
    try {
      const states = await this.states(watched, true);
      for (const state of states) for (const subscriber of this.watchers.get(state.accountId) ?? []) subscriber.send(FrameType.PRESENCE, state);
    } catch (error) {
      this.log(`[presence] resync failed: ${(error as Error).message}`);
    }
  }

  stop(): void {
    for (const { timer } of this.graceTimers.values()) clearTimeout(timer);
    this.graceTimers.clear();
  }
}
