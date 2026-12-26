/**
 * Group conversations (SPEC.md §5.6): creation, membership and role changes,
 * and the SYSTEM notices that make every change visible to every member.
 * Each request is one transaction on a locked conversation row, so changes to
 * one group happen one at a time and each gets its own conv_seq.
 */
import { randomBytes } from "node:crypto";
import { CONVERSATION_ID_BYTES, Kind, ProtocolError_Code, SystemNotice_Event, uuidv7, type FrameType, type PayloadOf } from "@network-chat/protocol";
import type pg from "pg";
import type { Limits } from "../config.js";
import type { ConversationRecord, DeviceAddress, Store } from "../store.js";
import { encodeEnvelope, systemBody } from "./envelopes.js";
import { badRequest, RequestError } from "./errors.js";
import type { DeliveryBus } from "../cluster/directory.js";

type GroupCreate = PayloadOf<typeof FrameType.GROUP_CREATE>;
type GroupUpdate = PayloadOf<typeof FrameType.GROUP_UPDATE>;

interface Notice {
  event: SystemNotice_Event;
  /** null when the server itself made the change (promoting a new admin). */
  actor: DeviceAddress | null;
  accounts?: bigint[];
  title?: string;
  /** Accounts whose devices hear about it. */
  recipients: bigint[];
}

const forbidden = (message: string) => new RequestError(ProtocolError_Code.FORBIDDEN, message);
const unique = (ids: bigint[]) => [...new Set(ids)];

export class Groups {
  constructor(
    private readonly store: Store,
    private readonly bus: DeliveryBus,
    private readonly limits: Limits,
  ) {}

  private title(value: string): string {
    const title = value.trim();
    if (!title || [...title].length > this.limits.maxGroupTitle) throw badRequest(`a group title is 1-${this.limits.maxGroupTitle} characters`);
    return title;
  }

  private accounts(list: { accountIds: bigint[] } | undefined): bigint[] {
    const ids = unique(list?.accountIds ?? []);
    if (ids.length === 0) throw badRequest("name at least one account");
    if (ids.length > this.limits.maxChangeAccounts) throw badRequest(`at most ${this.limits.maxChangeAccounts} accounts per change`);
    return ids;
  }

  private async requireAccounts(ids: bigint[]): Promise<void> {
    const existing = new Set(await this.store.existingAccounts(ids));
    const missing = ids.filter((id) => !existing.has(id));
    if (missing.length) throw new RequestError(ProtocolError_Code.NOT_FOUND, `no account ${missing.join(", ")}`);
  }

  async create(actor: DeviceAddress, request: GroupCreate): Promise<ConversationRecord> {
    const title = this.title(request.title);
    const others = unique(request.memberAccountIds).filter((id) => id !== actor.accountId);
    if (others.length === 0) throw badRequest("a group needs at least one other member");
    if (others.length + 1 > this.limits.maxGroupMembers) throw badRequest(`a group has at most ${this.limits.maxGroupMembers} members`);
    await this.requireAccounts(others);
    const conversationId = randomBytes(CONVERSATION_ID_BYTES);
    const placed = await this.store.transaction(async (client) => {
      await this.store.createGroup(client, conversationId, title);
      await this.store.addMembers(client, conversationId, [actor.accountId], "admin");
      await this.store.addMembers(client, conversationId, others, "member");
      return this.announce(client, conversationId, {
        event: SystemNotice_Event.GROUP_CREATED,
        actor,
        accounts: others,
        title,
        recipients: [actor.accountId, ...others],
      });
    });
    this.bus.notify(placed);
    return (await this.store.conversation(conversationId))!;
  }

  async update(actor: DeviceAddress, request: GroupUpdate): Promise<ConversationRecord> {
    if (request.conversationId.length !== CONVERSATION_ID_BYTES) throw badRequest(`conversation_id must be ${CONVERSATION_ID_BYTES} bytes`);
    const change = request.change;
    if (change.case === undefined) throw badRequest("GROUP_UPDATE needs a change");
    if (change.case === "addMembers") await this.requireAccounts(this.accounts(change.value));

    const { placed, lostAccess } = await this.store.transaction(async (client) => {
      await this.store.lockConversation(client, request.conversationId);
      const conversation = await this.store.conversation(request.conversationId, client);
      if (!conversation) throw new RequestError(ProtocolError_Code.NOT_FOUND, "no such conversation");
      if (conversation.kind !== "group") throw badRequest("direct conversations can't be changed");
      const me = conversation.members.find((member) => member.accountId === actor.accountId);
      if (!me) throw forbidden("not a member of this group");
      const isAdmin = me.role === "admin";
      const requireAdmin = () => {
        if (!isAdmin) throw forbidden("only admins can do that");
      };
      const memberIds = conversation.members.map((member) => member.accountId);
      const requireMembers = (ids: bigint[]) => {
        const strangers = ids.filter((id) => !memberIds.includes(id));
        if (strangers.length) throw badRequest(`not members: ${strangers.join(", ")}`);
      };
      const notices: Notice[] = [];
      let lostAccess: bigint[] = [];

      switch (change.case) {
        case "addMembers": {
          requireAdmin();
          const added = this.accounts(change.value).filter((id) => !memberIds.includes(id));
          if (added.length === 0) throw badRequest("they're already members");
          if (memberIds.length + added.length > this.limits.maxGroupMembers) throw badRequest(`a group has at most ${this.limits.maxGroupMembers} members`);
          await this.store.addMembers(client, request.conversationId, added, "member");
          notices.push({ event: SystemNotice_Event.MEMBERS_ADDED, actor, accounts: added, recipients: [...memberIds, ...added] });
          break;
        }
        case "removeMembers": {
          requireAdmin();
          const removed = this.accounts(change.value);
          if (removed.includes(actor.accountId)) throw badRequest("use leave to remove yourself");
          requireMembers(removed);
          await this.store.removeMembers(client, request.conversationId, removed);
          // The removed members hear about it too, so they know why messages stop.
          notices.push({ event: SystemNotice_Event.MEMBERS_REMOVED, actor, accounts: removed, recipients: memberIds });
          lostAccess = removed;
          break;
        }
        case "makeAdmins": {
          requireAdmin();
          const promoted = this.accounts(change.value);
          requireMembers(promoted);
          const changed = promoted.filter((id) => conversation.members.find((m) => m.accountId === id)!.role !== "admin");
          if (changed.length === 0) break;
          await this.store.setRole(client, request.conversationId, changed, "admin");
          notices.push({ event: SystemNotice_Event.ADMINS_ADDED, actor, accounts: changed, recipients: memberIds });
          break;
        }
        case "makeMembers": {
          requireAdmin();
          const demoted = this.accounts(change.value);
          requireMembers(demoted);
          const changed = demoted.filter((id) => conversation.members.find((m) => m.accountId === id)!.role === "admin");
          if (changed.length === 0) break;
          const adminsLeft = conversation.members.filter((m) => m.role === "admin" && !changed.includes(m.accountId));
          if (adminsLeft.length === 0) throw badRequest("a group needs at least one admin");
          await this.store.setRole(client, request.conversationId, changed, "member");
          notices.push({ event: SystemNotice_Event.ADMINS_REMOVED, actor, accounts: changed, recipients: memberIds });
          break;
        }
        case "setTitle": {
          requireAdmin();
          const title = this.title(change.value);
          await this.store.setTitle(client, request.conversationId, title);
          notices.push({ event: SystemNotice_Event.TITLE_CHANGED, actor, title, recipients: memberIds });
          break;
        }
        case "leave": {
          if (!change.value) throw badRequest("leave must be true");
          await this.store.removeMembers(client, request.conversationId, [actor.accountId]);
          notices.push({ event: SystemNotice_Event.MEMBER_LEFT, actor, recipients: memberIds });
          lostAccess = [actor.accountId];
          const remaining = conversation.members.filter((m) => m.accountId !== actor.accountId);
          if (isAdmin && remaining.length && !remaining.some((m) => m.role === "admin")) {
            // The last admin left: the longest-standing member takes over.
            const successor = remaining[0].accountId; // members are ordered by joined_at
            await this.store.setRole(client, request.conversationId, [successor], "admin");
            notices.push({ event: SystemNotice_Event.ADMINS_ADDED, actor: null, accounts: [successor], recipients: remaining.map((m) => m.accountId) });
          }
          break;
        }
      }

      const placed: DeviceAddress[] = [];
      for (const notice of notices) placed.push(...(await this.announce(client, request.conversationId, notice)));
      return { placed, lostAccess };
    });

    this.bus.notify(placed);
    // Their presence subscriptions live on gateways: every gateway rechecks its own.
    this.bus.revalidatePresence(lostAccess);
    return (await this.store.conversation(request.conversationId))!;
  }

  /**
   * Appends a SYSTEM notice to every recipient device, the one that made the
   * change included: that's how it learns the change's place (conv_seq) in the
   * timeline. The notice body is stored once and shared by all their entries.
   */
  private async announce(client: pg.ClientBase, conversationId: Uint8Array, notice: Notice): Promise<DeviceAddress[]> {
    const convSeq = await this.store.nextConversationSeq(client, conversationId);
    const targets = await this.store.lockDevices(client, unique(notice.recipients));
    const { actor } = notice;
    const header = encodeEnvelope({
      msgId: uuidv7(),
      conversationId,
      convSeq,
      senderAccount: actor?.accountId ?? 0n,
      senderDevice: actor?.deviceId ?? 0,
      serverTimeMs: BigInt(Date.now()),
      kind: Kind.SYSTEM,
    });
    const payloadId = await this.store.storePayload(
      client,
      systemBody({ event: notice.event, actorAccount: actor?.accountId ?? 0n, accounts: notice.accounts ?? [], title: notice.title ?? "" }),
    );
    return this.store.appendToInboxes(
      client,
      targets.map((device) => ({ ...device, envelope: header, payloadId })),
      this.limits.inboxTtlMs,
    );
  }

  /** The given conversations (or all, when `ids` is empty) that `actor` belongs to. */
  async conversations(actor: DeviceAddress, ids: Uint8Array[]): Promise<ConversationRecord[]> {
    if (ids.length > this.limits.maxLookupItems) throw badRequest(`at most ${this.limits.maxLookupItems} conversations per request`);
    if (ids.some((id) => id.length !== CONVERSATION_ID_BYTES)) throw badRequest(`conversation ids are ${CONVERSATION_ID_BYTES} bytes`);
    return this.store.conversations(ids, undefined, actor.accountId);
  }

  /** "Message info" for one of the actor's own group messages. */
  async receipts(actor: DeviceAddress, conversationId: Uint8Array, msgId: Uint8Array) {
    const detail = await this.store.receiptDetail(actor.accountId, conversationId, msgId);
    if (!detail) throw new RequestError(ProtocolError_Code.NOT_FOUND, "not a message you sent in this conversation");
    return detail;
  }
}
