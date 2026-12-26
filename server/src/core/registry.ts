/**
 * The connections this gateway holds, and their entries in the shared session
 * registry (cluster/directory.ts) so that any node can reach them.
 *
 * Registration happens locally at once and in the shared registry right
 * after; the session reads its inbox only once both are done, so a message
 * placed in between is found by that read rather than lost. Messages for a
 * device on this gateway (hints, typing, revocations, replacements) arrive
 * through the directory, from routers on any node.
 */
import { FrameType } from "@network-chat/protocol";
import { typingNoticeOf, type Directory, type GatewayMessage, type TypingNotice } from "../cluster/directory.js";
import type { DeviceAddress } from "../store.js";

export interface RegisteredSession extends DeviceAddress {
  /** Unique on this gateway. */
  readonly connId: number;
  /** New inbox entries may be waiting: look. */
  notify(): void;
  /** Another connection for the same device took over (SPEC.md §4). */
  replaced(): void;
  /** The primary removed this device from the account's list, or the account was recovered. */
  revoked(): void;
  send(type: typeof FrameType.TYPING_NOTICE, message: TypingNotice): void;
}

const key = (accountId: bigint | string, deviceId: number) => `${accountId}:${deviceId}`;

export class SessionRegistry<S extends RegisteredSession = RegisteredSession> {
  private readonly byConn = new Map<number, S>();
  private readonly byDevice = new Map<string, S>();
  private readonly byAccount = new Map<bigint, Set<S>>();
  private nextConnId = 1;
  /** Writes to the shared registry still under way (a stopping gateway waits for them). */
  private readonly writes = new Set<Promise<unknown>>();

  constructor(
    private readonly directory: Directory,
    private readonly log: (message: string) => void,
  ) {
    directory.on("gateway", (message) => this.deliver(message));
    directory.on("resync", () => void this.resync());
  }

  newConnId(): number {
    return this.nextConnId++;
  }

  /**
   * Registers an authenticated session. A previous connection of the same
   * device is told it was replaced, here or on whichever gateway holds it.
   */
  async register(session: S): Promise<{ cameOnline: boolean; version: number }> {
    const previous = this.byDevice.get(key(session.accountId, session.deviceId));
    if (previous && previous !== session) {
      this.removeLocal(previous);
      previous.replaced();
    }
    this.byConn.set(session.connId, session);
    this.byDevice.set(key(session.accountId, session.deviceId), session);
    const sessions = this.byAccount.get(session.accountId) ?? new Set<S>();
    sessions.add(session);
    this.byAccount.set(session.accountId, sessions);
    try {
      return await this.track(this.directory.register(session, session.connId));
    } catch (error) {
      // Reachable from this gateway only until the store is back (then resync() registers it).
      this.log(`[registry] ${session.accountId}/${session.deviceId} not registered cluster-wide: ${(error as Error).message}`);
      return { cameOnline: false, version: 0 };
    }
  }

  /** Removes a session if it's still registered. Returns true if its account now has no connection anywhere. */
  async unregister(session: S): Promise<boolean> {
    if (this.byConn.get(session.connId) !== session) return false;
    const lastLocal = this.removeLocal(session);
    try {
      return await this.track(this.directory.unregister(session, session.connId, lastLocal));
    } catch (error) {
      this.log(`[registry] ${session.accountId}/${session.deviceId} not unregistered cluster-wide: ${(error as Error).message}`);
      return false;
    }
  }

  private track<T>(write: Promise<T>): Promise<T> {
    this.writes.add(write);
    void write.finally(() => this.writes.delete(write)).catch(() => {});
    return write;
  }

  /** Resolves once every registry write started so far has finished. */
  async idle(): Promise<void> {
    while (this.writes.size > 0) await Promise.allSettled([...this.writes]);
  }

  /** Returns true if the account has no session left on this gateway. */
  private removeLocal(session: S): boolean {
    this.byConn.delete(session.connId);
    if (this.byDevice.get(key(session.accountId, session.deviceId)) === session) this.byDevice.delete(key(session.accountId, session.deviceId));
    const sessions = this.byAccount.get(session.accountId);
    sessions?.delete(session);
    if (sessions && sessions.size > 0) return false;
    this.byAccount.delete(session.accountId);
    return true;
  }

  session(address: DeviceAddress): S | undefined {
    return this.byDevice.get(key(address.accountId, address.deviceId));
  }

  sessionsOf(accountId: bigint): S[] {
    return [...(this.byAccount.get(accountId) ?? [])];
  }

  all(): S[] {
    return [...this.byConn.values()];
  }

  get size(): number {
    return this.byConn.size;
  }

  private deliver(message: GatewayMessage): void {
    switch (message.t) {
      case "n":
        for (const device of message.d) {
          const [accountId, deviceId] = device.split(":");
          this.byDevice.get(key(accountId, Number(deviceId)))?.notify();
        }
        return;
      case "t": {
        const notice = typingNoticeOf(message);
        for (const accountId of message.a) for (const session of this.sessionsOf(BigInt(accountId))) session.send(FrameType.TYPING_NOTICE, notice);
        return;
      }
      case "r":
        this.byDevice.get(key(message.a, message.d))?.revoked();
        return;
      case "x": {
        const session = this.byConn.get(message.c);
        if (!session || String(session.accountId) !== message.a || session.deviceId !== message.d) return;
        this.removeLocal(session);
        session.replaced();
        return;
      }
    }
  }

  /**
   * The store was unreachable for a while: hints sent meanwhile are lost, and
   * if it restarted, so are this gateway's registrations. Or a janitor took
   * this gateway for dead and removed them. Write them again, say the accounts
   * are online (in case the janitor said otherwise), then have every session
   * look at its inbox.
   */
  private async resync(): Promise<void> {
    const sessions = this.all();
    try {
      await this.directory.reregister(sessions);
      await this.directory.announceOnline([...new Set(sessions.map((session) => session.accountId))]);
      this.log(`[registry] re-registered ${sessions.length} connection(s)`);
    } catch (error) {
      this.log(`[registry] re-registration failed: ${(error as Error).message}`);
    }
    for (const session of sessions) session.notify();
  }
}
