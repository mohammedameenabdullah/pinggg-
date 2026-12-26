/**
 * Who is in the cluster: service discovery by heartbeat.
 *
 * Every node keeps a record in the key-value store with a short expiry and
 * rewrites it every `heartbeatMs`. A node that stops (crash, power cut, network
 * partition) stops rewriting it, the record expires, and the others conclude
 * it's dead: that's a lease, the usual way to detect failure when you can't
 * tell a dead node from a slow one. Joins, drains, and graceful leaves are
 * also announced on a channel, so the others react in milliseconds instead of
 * at their next poll.
 *
 *   ncp:nodes        set      every instance id that has announced itself
 *   ncp:node:{id}    string   its NodeInfo as JSON, expiring after `ttlMs`
 *   ncp:cluster      channel  {"t":"join"|"drain"|"leave"|"dead", "n": NodeInfo}
 *
 * A missing record alone doesn't prove a node dead. If the store restarted,
 * every record is gone, and while it was down nobody could renew one; that's
 * the store's outage, not the nodes'. So a node is judged by when this node
 * last saw its record, and time this node spent unable to read the store
 * doesn't count against anyone: after an outage, everyone gets a full lease to
 * write their record again.
 *
 * A lease still can't tell a dead node from one stalled for longer than a
 * lease (a long GC pause, an overloaded machine). So the janitor that cleans
 * up after a node announces it ("dead"); a node that reads its own name there
 * was only slow, and writes its record and its registrations back ("fencing"
 * the mistake instead of living with it).
 */
import { EventEmitter } from "node:events";
import type { Kv } from "@network-chat/kv";
import type { Role } from "../config.js";

export type { Role };

export interface NodeInfo {
  /** Unique per process start, e.g. "g1-4f9a2c". */
  id: string;
  /** SERVER_ID, stable across restarts, e.g. "g1". */
  name: string;
  roles: Role[];
  /** host:port of the internal link, for routers. */
  link: string | null;
  pid: number;
  startedMs: number;
  draining: boolean;
}

export const CLUSTER_CHANNEL = "ncp:cluster";
const NODES_KEY = "ncp:nodes";
const nodeKey = (id: string) => `ncp:node:${id}`;

export interface MembershipOptions {
  heartbeatMs: number;
  ttlMs: number;
}

export class Membership extends EventEmitter {
  private readonly live = new Map<string, { info: NodeInfo; seenAt: number }>();
  /** Instances known to be gone, so registrations naming them can be ignored. Bounded. */
  private readonly dead = new Set<string>();
  /** Listed in the set with no record, never seen alive by this node: since when. */
  private readonly suspects = new Map<string, number>();
  /** When this node last read the membership: the time since then, beyond a heartbeat, it was blind. */
  private lastPollAt = Date.now();
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  private stopped = false;

  constructor(
    private readonly kv: Kv,
    readonly self: NodeInfo,
    private readonly options: MembershipOptions,
    private readonly log: (message: string) => void,
  ) {
    super();
    this.live.set(self.id, { info: self, seenAt: Date.now() });
    kv.on("message", (channel, message) => {
      if (channel === CLUSTER_CHANNEL) this.announcement(message);
    });
    // The store is back, maybe empty: write this node's record now, not at the next tick, so a
    // janitor checking for it before cleaning up finds it.
    kv.on("resync", () => {
      if (!this.stopped) this.beat().catch(() => {});
    });
  }

  async start(): Promise<void> {
    await this.beat();
    await this.kv.subscribe(CLUSTER_CHANNEL);
    await this.announce("join");
    await this.poll();
    this.timer = setInterval(() => void this.tick(), this.options.heartbeatMs);
    this.timer.unref();
  }

  /** Live nodes, this one included. */
  nodes(): NodeInfo[] {
    return [...this.live.values()].map((entry) => entry.info);
  }

  /**
   * Routers taking new work: alive and not draining. If a name has two
   * instances (a restart overlapping its predecessor), the newer one.
   */
  routers(): NodeInfo[] {
    const byName = new Map<string, NodeInfo>();
    for (const node of this.nodes()) {
      if (!node.roles.includes("router") || node.draining || this.dead.has(node.id)) continue;
      const other = byName.get(node.name);
      if (!other || other.startedMs < node.startedMs) byName.set(node.name, node);
    }
    return [...byName.values()];
  }

  isDead(id: string): boolean {
    return this.dead.has(id);
  }

  /** Whether the node's record is in the store right now (the janitor looks once more before acting). */
  async hasLease(id: string): Promise<boolean> {
    return (await this.kv.command("EXISTS", nodeKey(id))) === 1;
  }

  /** The janitor cleaned up after this instance: if it's alive after all, it hears so and recovers. */
  async announceDead(id: string): Promise<void> {
    await this.kv.command("PUBLISH", CLUSTER_CHANNEL, JSON.stringify({ t: "dead", n: { id } }));
  }

  /** This node is going away: stop sending it new work, but let what's running finish. */
  async setDraining(): Promise<void> {
    this.self.draining = true;
    await this.beat().catch(() => {});
    await this.announce("drain").catch(() => {});
  }

  async leave(): Promise<void> {
    this.stop();
    await this.kv.pipeline([["SREM", NODES_KEY, this.self.id], ["DEL", nodeKey(this.self.id)]]).catch(() => {});
    await this.announce("leave").catch(() => {});
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** The janitor finished with a dead instance: it can leave the set for good. */
  async forget(id: string): Promise<void> {
    await this.kv.command("SREM", NODES_KEY, id);
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.beat();
      await this.poll();
    } catch {
      // The store is unreachable: keep the last known membership; the client reconnects on its own.
    }
  }

  private async beat(): Promise<void> {
    // SADD every time too, so the set is rebuilt after a store restart.
    await this.kv.pipeline([
      ["SADD", NODES_KEY, this.self.id],
      ["SET", nodeKey(this.self.id), JSON.stringify(this.self), "PX", this.options.ttlMs],
    ]);
  }

  private async announce(type: "join" | "drain" | "leave"): Promise<void> {
    await this.kv.command("PUBLISH", CLUSTER_CHANNEL, JSON.stringify({ t: type, n: this.self }));
  }

  private async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      const ids = (await this.kv.command("SMEMBERS", NODES_KEY)) as string[];
      const records = ids.length ? ((await this.kv.command("MGET", ...ids.map(nodeKey))) as (string | null)[]) : [];
      const now = Date.now();
      // Time spent unable to read the store (it was down, or this node was stalled) isn't held
      // against anyone: move the last sightings forward by it.
      const blind = now - this.lastPollAt - this.options.heartbeatMs;
      this.lastPollAt = now;
      if (blind > 0) {
        for (const entry of this.live.values()) entry.seenAt = Math.min(now, entry.seenAt + blind);
        for (const [id, since] of this.suspects) this.suspects.set(id, Math.min(now, since + blind));
      }
      let changed = false;
      ids.forEach((id, i) => {
        const record = records[i];
        if (id === this.self.id) return;
        if (record) {
          const info = JSON.parse(record) as NodeInfo;
          const previous = this.live.get(id);
          if (!previous || previous.info.draining !== info.draining) changed = true;
          this.live.set(id, { info, seenAt: now });
          this.suspects.delete(id);
          this.dead.delete(id);
        } else if (!this.live.has(id) && !this.dead.has(id)) {
          // Listed with no record, and never seen alive here: a lease from now to show up.
          const since = this.suspects.get(id) ?? now;
          this.suspects.set(id, since);
          if (now - since > this.options.ttlMs) {
            this.suspects.delete(id);
            this.died(id, "expired");
          }
        }
        // A node seen alive before is judged below, by when it was last seen.
      });
      for (const [id, entry] of this.live) {
        if (id === this.self.id || now - entry.seenAt <= this.options.ttlMs) continue;
        this.live.delete(id);
        changed = true;
        this.died(id, "expired");
      }
      if (changed) this.emit("change");
    } finally {
      this.polling = false;
    }
  }

  private died(id: string, how: "expired" | "left"): void {
    if (this.dead.has(id)) return;
    this.dead.add(id);
    if (this.dead.size > 1_000) this.dead.delete(this.dead.values().next().value!);
    if (how === "expired") this.log(`[cluster] node ${id} is gone (its lease expired)`);
    this.emit("dead", id, how);
  }

  private announcement(message: string): void {
    let parsed: { t?: string; n?: NodeInfo };
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }
    const node = parsed.n;
    if (parsed.t === "dead" && node?.id === this.self.id && !this.stopped) {
      this.log("[cluster] the others took this node for dead (it was too slow to renew its lease): announcing it again");
      this.beat().catch(() => {});
      this.emit("presumedDead");
      return;
    }
    if (!node || node.id === this.self.id) return;
    if (parsed.t === "join" || parsed.t === "drain") {
      if (parsed.t === "join") this.log(`[cluster] ${node.name} (${node.roles.join("+")}) joined as ${node.id}`);
      else this.log(`[cluster] ${node.name} is draining`);
      this.live.set(node.id, { info: node, seenAt: Date.now() });
      this.dead.delete(node.id);
      this.emit("change");
    } else if (parsed.t === "leave") {
      this.log(`[cluster] ${node.name} left`);
      this.live.delete(node.id);
      this.emit("change");
      this.died(node.id, "left");
    }
  }
}
