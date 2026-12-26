/**
 * SEND, RECEIPT, and TYPING: everything that moves data between accounts
 * (SPEC.md §5, §6). Each SEND and RECEIPT is one database transaction that
 * appends to the target devices' inboxes; once it commits, the router nudges
 * whichever of those devices are connected. A device that isn't connected
 * finds the entries when it next authenticates.
 */
import {
  bytesEqual,
  CONVERSATION_ID_BYTES,
  devicesHash,
  directConversationId,
  FrameType,
  Kind,
  MSG_ID_BYTES,
  ProtocolError_Code,
  ReceiptType,
  uuidv7,
  type PayloadOf,
} from "@network-chat/protocol";
import type pg from "pg";
import type { Limits } from "../config.js";
import type { DeviceAddress, InboxItem, Store } from "../store.js";
import { ciphertextBody, encodeEnvelope } from "./envelopes.js";
import { badRequest, RequestError } from "./errors.js";
import type { ReceiptAggregator } from "./receipts.js";
import type { DeliveryBus } from "../cluster/directory.js";

type Send = PayloadOf<typeof FrameType.SEND>;
type Receipt = PayloadOf<typeof FrameType.RECEIPT>;
type Typing = PayloadOf<typeof FrameType.TYPING>;

const addressKey = (address: DeviceAddress) => `${address.accountId}:${address.deviceId}`;
const sameDevice = (a: DeviceAddress, b: DeviceAddress) => a.accountId === b.accountId && a.deviceId === b.deviceId;

export class Router {
  constructor(
    private readonly store: Store,
    private readonly bus: DeliveryBus,
    private readonly limits: Limits,
    private readonly receipts: ReceiptAggregator,
  ) {}

  // ---- SEND (SPEC.md §5.2) -------------------------------------------------------

  async send(sender: DeviceAddress, send: Send): Promise<{ convSeq: bigint; serverTimeMs: bigint }> {
    const entries = this.validateSend(send);
    try {
      const result = await this.store.transaction(async (client) => {
        // 1. Dedup: a retry of an accepted SEND gets the original answer, and nothing is stored again.
        const previous = await this.store.acceptedSend(client, sender, send.msgId);
        if (previous) return { convSeq: previous.convSeq, serverTimeMs: previous.serverTimeMs, placed: [] as DeviceAddress[], retryOf: previous.conversationId };

        // 2. Authorise, creating the direct conversation on first use.
        const conversation = await this.conversationForSend(client, sender, send.conversationId, entries?.map((entry) => entry.accountId) ?? []);
        if (send.body.case === "shared" && conversation.kind !== "group") throw badRequest("a shared ciphertext is only for group conversations");

        // 4. Order (taken before the devices so the conversation row is always locked first).
        const convSeq = await this.store.nextConversationSeq(client, send.conversationId);
        const devices = await this.store.lockDevices(client, conversation.members);
        const serverTimeMs = BigInt(Date.now());
        const header = {
          msgId: send.msgId,
          conversationId: send.conversationId,
          convSeq,
          senderAccount: sender.accountId,
          senderDevice: sender.deviceId,
          serverTimeMs,
          kind: Kind.MESSAGE,
        };

        // 5. Fan out on write: one inbox entry per target device.
        let items: InboxItem[];
        if (send.body.case === "shared") {
          // Groups: the sender must have encrypted for exactly the devices the
          // server has (SPEC.md §5.7), and the body is stored once.
          const targets = devices.filter((device) => !sameDevice(device, sender));
          if (!bytesEqual(devicesHash(targets), send.devicesHash)) {
            throw new RequestError(ProtocolError_Code.MISMATCHED_DEVICES, "the group's devices have changed: refresh the members' device lists");
          }
          const distributions = this.keyDistributions(send, targets);
          const payloadId = await this.store.storePayload(client, ciphertextBody(send.body.value));
          const envelope = encodeEnvelope(header);
          items = targets.map((device) => {
            // A device that's getting the sender's key gets it in its own copy of the header.
            const keyDistribution = distributions.get(addressKey(device));
            return { ...device, payloadId, envelope: keyDistribution ? encodeEnvelope({ ...header, keyDistribution }) : envelope };
          });
        } else {
          // 3. Pairwise: the targets must be exactly every member device except the sending one.
          this.checkDeviceSet(sender, devices, entries!);
          items = entries!.map((entry) => ({
            accountId: entry.accountId,
            deviceId: entry.deviceId,
            envelope: encodeEnvelope({ ...header, body: { case: "ciphertext", value: entry.ciphertext } }),
          }));
        }
        const placed = await this.store.appendToInboxes(client, items, this.limits.inboxTtlMs);
        await this.store.recordAcceptedSend(client, sender, send.msgId, send.conversationId, convSeq, serverTimeMs, conversation.members.length - 1);
        return { convSeq, serverTimeMs, placed, retryOf: null };
      });
      // 7. Notify the connected targets once the entries are committed.
      if (result.retryOf) this.rehint(sender, result.retryOf);
      else this.bus.notify(result.placed);
      return { convSeq: result.convSeq, serverTimeMs: result.serverTimeMs };
    } catch (error) {
      // A concurrent retry of the same msg_id committed first: answer with its result.
      if ((error as { constraint?: string }).constraint === "accepted_sends_pkey") {
        const previous = await this.store.acceptedSend(this.store.pool as unknown as pg.ClientBase, sender, send.msgId);
        if (previous) return previous;
      }
      throw error;
    }
  }

  /**
   * A retried SEND. Its entries were committed the first time, but whoever
   * committed them may have crashed, or lost the key-value store, before
   * hinting the recipients; then nothing would tell their gateways until the
   * next message. Hint the conversation's devices again: a hint only says
   * "look at your inbox", so an extra one costs a read. (The conversation is
   * the one recorded with the original, not whatever the retry claims.)
   */
  private rehint(sender: DeviceAddress, conversationId: Uint8Array): void {
    void (async () => {
      const members = (await this.store.conversationMembers(conversationId)) ?? [];
      const devices: DeviceAddress[] = [];
      for (const [accountId, records] of await this.store.devicesOf(members)) {
        for (const { deviceId } of records) if (!sameDevice({ accountId, deviceId }, sender)) devices.push({ accountId, deviceId });
      }
      this.bus.notify(devices);
    })().catch(() => {}); // only a hint: the next message, ack, or reconnect reads the inbox anyway
  }

  /** Checks the request; returns the per-device entries, or null for a shared body. */
  private validateSend(send: Send) {
    if (send.msgId.length !== MSG_ID_BYTES) throw badRequest(`msg_id must be ${MSG_ID_BYTES} bytes`);
    if (send.conversationId.length !== CONVERSATION_ID_BYTES) throw badRequest(`conversation_id must be ${CONVERSATION_ID_BYTES} bytes`);
    if (send.kind !== Kind.MESSAGE) throw badRequest("SEND carries kind MESSAGE; receipts use the RECEIPT frame");
    if (send.body.case === "shared") {
      if (send.body.value.length === 0 || send.body.value.length > this.limits.maxCiphertextBytes) {
        throw badRequest(`the ciphertext must be 1-${this.limits.maxCiphertextBytes} bytes`);
      }
      if (send.devicesHash.length !== 32) throw badRequest("a shared ciphertext needs devices_hash (32 bytes)");
      return null;
    }
    if (send.body.case !== "perDevice") throw badRequest("SEND needs a per-device or a shared ciphertext");
    if (send.keyDistribution.length || send.devicesHash.length) throw badRequest("key_distribution and devices_hash go with a shared ciphertext");
    const entries = send.body.value.entries;
    if (entries.length === 0 || entries.length > this.limits.maxPerDeviceEntries) {
      throw badRequest(`per_device must hold 1-${this.limits.maxPerDeviceEntries} entries`);
    }
    const seen = new Set<string>();
    for (const entry of entries) {
      if (entry.deviceId <= 0) throw badRequest("device ids start at 1");
      if (entry.ciphertext.length === 0 || entry.ciphertext.length > this.limits.maxCiphertextBytes) {
        throw badRequest(`each ciphertext must be 1-${this.limits.maxCiphertextBytes} bytes`);
      }
      const key = addressKey(entry);
      if (seen.has(key)) throw badRequest(`device ${key} appears twice`);
      seen.add(key);
    }
    return entries;
  }

  private async conversationForSend(
    client: pg.ClientBase,
    sender: DeviceAddress,
    conversationId: Uint8Array,
    targetAccounts: bigint[],
  ): Promise<{ kind: "direct" | "group"; members: bigint[] }> {
    const conversation = await this.store.conversation(conversationId, client);
    if (conversation) {
      const members = conversation.members.map((member) => member.accountId);
      if (!members.includes(sender.accountId)) throw new RequestError(ProtocolError_Code.FORBIDDEN, "not a member of this conversation");
      return { kind: conversation.kind, members };
    }
    // No such conversation yet: it can only be a direct one, named by the two accounts.
    const others = [...new Set(targetAccounts)].filter((account) => account !== sender.accountId);
    if (others.length !== 1) throw new RequestError(ProtocolError_Code.NOT_FOUND, "no such conversation");
    const [peer] = others;
    if (!bytesEqual(directConversationId(sender.accountId, peer), conversationId)) {
      throw badRequest("conversation_id isn't the direct conversation between these two accounts");
    }
    // On the transaction's connection: a second one from the pool, taken while this one is held, deadlocks the pool under load.
    if (!(await this.store.accountExists(peer, client))) throw new RequestError(ProtocolError_Code.NOT_FOUND, `no account ${peer}`);
    await this.store.ensureDirectConversation(client, conversationId, sender.accountId, peer);
    return { kind: "direct", members: [sender.accountId, peer] };
  }

  /** The key distribution entries of a group SEND, by target device. Every entry must be for a target. */
  private keyDistributions(send: Send, targets: DeviceAddress[]): Map<string, Uint8Array> {
    if (send.keyDistribution.length > this.limits.maxPerDeviceEntries) throw badRequest(`at most ${this.limits.maxPerDeviceEntries} key_distribution entries`);
    const targetKeys = new Set(targets.map(addressKey));
    const result = new Map<string, Uint8Array>();
    for (const entry of send.keyDistribution) {
      const key = addressKey(entry);
      if (!targetKeys.has(key)) throw badRequest(`key_distribution for ${key}, which isn't a device of this group`);
      if (result.has(key)) throw badRequest(`key_distribution for ${key} appears twice`);
      if (entry.ciphertext.length === 0 || entry.ciphertext.length > this.limits.maxCiphertextBytes) {
        throw badRequest(`each key_distribution ciphertext must be 1-${this.limits.maxCiphertextBytes} bytes`);
      }
      result.set(key, entry.ciphertext);
    }
    return result;
  }

  private checkDeviceSet(sender: DeviceAddress, devices: DeviceAddress[], entries: DeviceAddress[]): void {
    const expected = devices.filter((device) => !sameDevice(device, sender));
    const expectedKeys = new Set(expected.map(addressKey));
    const providedKeys = new Set(entries.map(addressKey));
    const missing = expected.filter((device) => !providedKeys.has(addressKey(device)));
    const extra = entries.filter((entry) => !expectedKeys.has(addressKey(entry))).map(({ accountId, deviceId }) => ({ accountId, deviceId }));
    if (missing.length || extra.length) {
      throw new RequestError(ProtocolError_Code.MISMATCHED_DEVICES, "the conversation's device list has changed", {
        details: { case: "mismatchedDevices", value: { missing, extra } },
      });
    }
  }

  // ---- RECEIPT (SPEC.md §5.4, §5.6) ----------------------------------------------

  async receipt(reader: DeviceAddress, receipt: Receipt): Promise<void> {
    if (receipt.conversationId.length !== CONVERSATION_ID_BYTES) throw badRequest(`conversation_id must be ${CONVERSATION_ID_BYTES} bytes`);
    if (receipt.type !== ReceiptType.DELIVERED && receipt.type !== ReceiptType.READ) throw badRequest("receipt type must be DELIVERED or READ");
    if (receipt.refs.length === 0 || receipt.refs.length > this.limits.maxReceiptRefs) throw badRequest(`refs must hold 1-${this.limits.maxReceiptRefs} entries`);
    if (receipt.refs.some((ref) => ref.msgId.length !== MSG_ID_BYTES)) throw badRequest(`each msg_id must be ${MSG_ID_BYTES} bytes`);

    const conversation = await this.store.conversation(receipt.conversationId);
    if (!conversation) throw new RequestError(ProtocolError_Code.NOT_FOUND, "no such conversation");
    const members = conversation.members.map((member) => member.accountId);
    if (!members.includes(reader.accountId)) throw new RequestError(ProtocolError_Code.FORBIDDEN, "not a member of this conversation");

    // Group by original sender; a receipt only makes sense for someone else's messages.
    const bySender = new Map<bigint, Uint8Array[]>();
    for (const ref of receipt.refs) {
      if (ref.senderAccount === reader.accountId || !members.includes(ref.senderAccount)) continue;
      bySender.set(ref.senderAccount, [...(bySender.get(ref.senderAccount) ?? []), ref.msgId]);
    }
    if (bySender.size === 0) return;
    const read = receipt.type === ReceiptType.READ;
    const group = conversation.kind === "group";

    if (group) {
      // Recorded, then summarised for each sender at most once per interval (SPEC.md §5.6).
      for (const [senderAccount, msgIds] of bySender) {
        await this.store.recordGroupReceipts(receipt.conversationId, senderAccount, msgIds, reader.accountId, read);
        this.receipts.mark(senderAccount, receipt.conversationId, msgIds);
      }
      if (!read) return;
    }

    const placed = await this.store.transaction(async (client) => {
      const accounts = [...(group ? [] : bySender.keys()), ...(read ? [reader.accountId] : [])];
      const devices = await this.store.lockDevices(client, accounts);
      // READ also goes to the reader's own other devices, so their unread counts agree.
      const readerOthers = read ? devices.filter((d) => d.accountId === reader.accountId && d.deviceId !== reader.deviceId) : [];
      const serverTimeMs = BigInt(Date.now());
      const items: InboxItem[] = [];
      for (const [senderAccount, msgIds] of bySender) {
        const envelope = encodeEnvelope({
          msgId: uuidv7(),
          conversationId: receipt.conversationId,
          senderAccount: reader.accountId,
          senderDevice: reader.deviceId,
          serverTimeMs,
          kind: Kind.RECEIPT,
          body: { case: "receipt", value: { type: receipt.type, readerAccount: reader.accountId, readerDevice: reader.deviceId, msgIds } },
        });
        const senderDevices = group ? [] : devices.filter((d) => d.accountId === senderAccount);
        for (const device of [...senderDevices, ...readerOthers]) items.push({ ...device, envelope });
      }
      return this.store.appendToInboxes(client, items, this.limits.inboxTtlMs);
    });
    this.bus.notify(placed);
  }

  // ---- TYPING (SPEC.md §6): best effort, never queued ------------------------------

  async typing(sender: DeviceAddress, typing: Typing): Promise<void> {
    if (typing.conversationId.length !== CONVERSATION_ID_BYTES) return;
    const members = await this.store.conversationMembers(typing.conversationId);
    if (!members?.includes(sender.accountId)) return;
    // To every connection of the other members, on whichever gateways they are.
    this.bus.typing(
      members.filter((member) => member !== sender.accountId),
      { conversationId: typing.conversationId, accountId: sender.accountId, active: typing.active },
    );
  }
}
