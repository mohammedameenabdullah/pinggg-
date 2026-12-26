/**
 * How a gateway picks the router for a request: consistent hashing of the
 * sender's account over the routers it can reach (protocol/SPEC.md §14.3). All of
 * an account's requests go to the same router, so its per-account work stays in
 * one place, and when a router joins or leaves only about 1/n of the accounts
 * move.
 *
 * The ring holds the routers that are alive, not draining, and connected (or
 * in this process). A link that drops takes its router off the ring at once,
 * before membership notices it's dead, and requests that are safe to repeat
 * are retried on the next owner; others get an error rather than risk being
 * applied twice.
 */
import { ProtocolError_Code, type Frame } from "@network-chat/protocol";
import { errorFrame, IDEMPOTENT_TYPES, type RouterService } from "../core/routerService.js";
import type { DeviceAddress } from "../store.js";
import { LinkError, RouterLink } from "./link.js";
import type { Membership } from "./membership.js";
import { HashRing } from "./ring.js";

const RECONNECT_MIN_MS = 100;
const RECONNECT_MAX_MS = 2_000;

export interface RouterPoolOptions {
  callTimeoutMs: number;
}

export class RouterPool {
  private ring = new HashRing([]);
  /** Ring node (router name) → instance id. */
  private instanceOf = new Map<string, string>();
  private readonly links = new Map<string, RouterLink>();
  private readonly reconnects = new Map<string, { timer: NodeJS.Timeout | null; attempts: number }>();
  readonly stats = { forwarded: 0, local: 0, retried: 0, failed: 0 };
  private stopped = false;

  constructor(
    private readonly membership: Membership,
    /** This process's own router, if it is one. */
    private readonly local: RouterService | null,
    private readonly options: RouterPoolOptions,
    private readonly log: (message: string) => void,
  ) {
    membership.on("change", () => this.refresh());
  }

  start(): void {
    this.refresh();
  }

  /** Resolves once at least one router can take requests, or after `timeoutMs` regardless. */
  async ready(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.ring.nodes.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    return this.ring.nodes.length > 0;
  }

  /** Router names on the ring, for status displays. */
  get routers(): readonly string[] {
    return this.ring.nodes;
  }

  /** Which router (by name) owns an account right now. */
  ownerOf(accountId: bigint): string | null {
    return this.ring.lookup(String(accountId));
  }

  /** Reconciles links with membership: connect to new routers, let go of departed ones. */
  private refresh(): void {
    if (this.stopped) return;
    const routers = this.membership.routers();
    const wanted = new Set(routers.map((router) => router.id));
    for (const router of routers) {
      if (router.id === this.membership.self.id && this.local) continue;
      if (!router.link) continue;
      const link = this.links.get(router.id);
      if (!link || link.state === "closed") this.open(router.id, router.link);
    }
    for (const [id, link] of this.links) {
      if (wanted.has(id)) continue;
      this.links.delete(id);
      link.closeWhenIdle();
      const reconnect = this.reconnects.get(id);
      if (reconnect?.timer) clearTimeout(reconnect.timer);
      this.reconnects.delete(id);
    }
    this.rebuild();
  }

  private open(id: string, address: string): void {
    const link = new RouterLink(id, address, this.membership.self.id, this.options.callTimeoutMs);
    this.links.set(id, link);
    link.on("state", () => {
      this.rebuild();
      if (link.state === "closed" && this.links.get(id) === link) this.scheduleReconnect(id, address);
    });
    link.connect().then(
      () => {
        this.reconnects.delete(id);
        this.log(`[routing] linked to router ${id} at ${address}`);
      },
      () => {}, // "state" fired with closed; the reconnect is scheduled there
    );
  }

  /** The link dropped but membership still lists the router: try again, backing off. */
  private scheduleReconnect(id: string, address: string): void {
    if (this.stopped) return;
    const entry = this.reconnects.get(id) ?? { timer: null, attempts: 0 };
    if (entry.timer) return;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** entry.attempts++);
    entry.timer = setTimeout(
      () => {
        entry.timer = null;
        const stillWanted = this.membership.routers().some((router) => router.id === id);
        if (stillWanted && this.links.get(id)?.state === "closed") this.open(id, address);
      },
      delay / 2 + Math.random() * (delay / 2),
    );
    entry.timer.unref();
    this.reconnects.set(id, entry);
  }

  /** Puts every usable router on the ring. */
  private rebuild(): void {
    const instanceOf = new Map<string, string>();
    for (const router of this.membership.routers()) {
      const usable = router.id === this.membership.self.id ? this.local !== null : this.links.get(router.id)?.state === "up";
      if (usable) instanceOf.set(router.name, router.id);
    }
    const names = [...instanceOf.keys()];
    if (!this.ring.hasNodes(names)) {
      const before = this.ring.nodes.join(", ") || "none";
      this.ring = new HashRing(names);
      this.log(`[routing] ring: ${before} → ${names.sort().join(", ") || "none"}`);
    }
    this.instanceOf = instanceOf;
  }

  /** Sends a request to the owner of the sender's account and resolves with the frames to write back. */
  async forward(sender: DeviceAddress, frame: Frame): Promise<Uint8Array> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const name = this.ring.lookup(String(sender.accountId));
      const instance = name ? this.instanceOf.get(name) : undefined;
      if (!instance) break;
      if (instance === this.membership.self.id && this.local) {
        this.stats.local++;
        return this.local.handle(sender, frame);
      }
      const link = this.links.get(instance);
      if (!link) break;
      try {
        this.stats.forwarded++;
        return await link.call(sender, frame);
      } catch (error) {
        if (!(error instanceof LinkError)) throw error;
        // Never sent: always safe to try the next owner. Possibly applied: only if repeating is harmless.
        if (error.sent && !IDEMPOTENT_TYPES.has(frame.type)) {
          this.stats.failed++;
          return errorFrame(frame.id, ProtocolError_Code.OVERLOADED, "the router handling this request failed; it may or may not have been applied", { retryAfterMs: 500 });
        }
        if (error.timedOut) {
          this.stats.failed++;
          return errorFrame(frame.id, ProtocolError_Code.OVERLOADED, error.message, { retryAfterMs: 1_000 });
        }
        this.stats.retried++;
        if (link.state === "up") await new Promise((resolve) => setTimeout(resolve, 10)); // not yet off the ring
      }
    }
    this.stats.failed++;
    return errorFrame(frame.id, ProtocolError_Code.OVERLOADED, "no router is available right now", { retryAfterMs: 1_000 });
  }

  stop(): void {
    this.stopped = true;
    for (const entry of this.reconnects.values()) if (entry.timer) clearTimeout(entry.timer);
    for (const link of this.links.values()) link.closeWhenIdle();
  }
}
