/**
 * Aggregated group receipts (SPEC.md §5.6). Forwarding every member's receipt
 * to the sender would cost O(members) envelopes per message, twice (delivered
 * and read). Instead receipts are recorded, the affected messages are marked,
 * and at most once per interval each sender's devices get one envelope with
 * the current counts. The counts are snapshots, so a summary lost to a crash
 * is simply replaced by the next one.
 */
import { Kind, toHex, uuidv7 } from "@network-chat/protocol";
import type { Limits } from "../config.js";
import type { Store } from "../store.js";
import { encodeEnvelope } from "./envelopes.js";
import type { DeliveryBus } from "../cluster/directory.js";

interface Pending {
  senderAccount: bigint;
  conversationId: Uint8Array;
  msgIds: Map<string, Uint8Array>;
}

export class ReceiptAggregator {
  private readonly pending = new Map<string, Pending>();
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: Store,
    private readonly bus: DeliveryBus,
    private readonly limits: Limits,
    private readonly log: (message: string) => void,
  ) {}

  /** These messages' counts changed; their sender hears about it in the next summary. */
  mark(senderAccount: bigint, conversationId: Uint8Array, msgIds: Uint8Array[]): void {
    const key = `${senderAccount}:${toHex(conversationId)}`;
    const entry = this.pending.get(key) ?? { senderAccount, conversationId, msgIds: new Map() };
    for (const msgId of msgIds) entry.msgIds.set(toHex(msgId), msgId);
    this.pending.set(key, entry);
    this.timer ??= setTimeout(() => {
      this.timer = null;
      this.flushing = this.flushing.then(() => this.flush());
    }, this.limits.receiptAggregationMs);
  }

  private async flush(): Promise<void> {
    const batch = [...this.pending.values()];
    this.pending.clear();
    for (const entry of batch) {
      try {
        const counts = await this.store.receiptCounts(entry.senderAccount, [...entry.msgIds.values()]);
        const placed = await this.store.transaction(async (client) => {
          const devices = await this.store.lockDevices(client, [entry.senderAccount]);
          const envelope = encodeEnvelope({
            msgId: uuidv7(),
            conversationId: entry.conversationId,
            serverTimeMs: BigInt(Date.now()),
            kind: Kind.RECEIPT,
            body: { case: "receiptSummary", value: { messages: counts } },
          });
          return this.store.appendToInboxes(
            client,
            devices.map((device) => ({ ...device, envelope })),
            this.limits.inboxTtlMs,
          );
        });
        this.bus.notify(placed);
      } catch (error) {
        this.log(`[receipts] summary for ${entry.senderAccount} not sent: ${(error as Error).message}`);
      }
    }
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
