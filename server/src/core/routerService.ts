/**
 * The router's half of the gateway/router split (protocol/SPEC.md §14): every
 * request that needs the logic of messages, groups, keys, and lookups. A
 * gateway forwards the frame as it arrived, tagged with the device it
 * authenticated, and writes back whatever frames come out. The gateway never
 * needs to know what the request means; the router never sees a socket.
 *
 * Within one process the gateway calls handle() directly; across processes it
 * goes over the internal link (cluster/link.ts). Same code either way.
 */
import { isUnavailable } from "@network-chat/db";
import {
  ConversationKind,
  decodeFrame,
  encodeMessage,
  FrameError,
  FrameType,
  frameTypeName,
  ProtocolError_Code,
  Role,
  type DecodedFrame,
  type Frame,
  type PayloadInit,
} from "@network-chat/protocol";
import type { Limits } from "../config.js";
import type { ConversationRecord, DeviceAddress, Store } from "../store.js";
import { badRequest, RequestError } from "./errors.js";
import type { Groups } from "./groups.js";
import type { Keys } from "./keys.js";
import type { Router } from "./router.js";

/** A stored conversation as the CONVERSATION payload. */
export function conversationMessage(record: ConversationRecord): PayloadInit<typeof FrameType.CONVERSATION> {
  return {
    conversationId: record.id,
    kind: record.kind === "group" ? ConversationKind.GROUP : ConversationKind.DIRECT,
    title: record.title,
    createdMs: BigInt(record.createdAt.getTime()),
    members: record.members.map((member) => ({
      accountId: member.accountId,
      role: member.role === "admin" ? Role.ADMIN : Role.MEMBER,
      joinedMs: BigInt(member.joinedAt.getTime()),
    })),
  };
}

export function errorFrame(id: number, code: ProtocolError_Code, message: string, options: RequestError["options"] = {}): Uint8Array {
  return encodeMessage(FrameType.ERROR, { code, message, retryAfterMs: options.retryAfterMs ?? 0, details: options.details }, id);
}

const EMPTY = new Uint8Array(0);

/** The frame types a gateway hands to a router. */
export const ROUTED_TYPES: ReadonlySet<number> = new Set([
  FrameType.SEND,
  FrameType.RECEIPT,
  FrameType.TYPING,
  FrameType.DEVICES_GET,
  FrameType.PROFILES_GET,
  FrameType.GROUP_CREATE,
  FrameType.GROUP_UPDATE,
  FrameType.CONVERSATIONS_GET,
  FrameType.RECEIPTS_GET,
  FrameType.KEYS_UPLOAD,
  FrameType.KEYS_GET,
  FrameType.DEVICE_LIST_PUBLISH,
  FrameType.LINK_CREATE,
  FrameType.BACKUP_KEY_GET,
]);

/**
 * Requests that are safe to send again if the router handling them died
 * mid-request: repeating them changes nothing (SEND is deduplicated by msg_id,
 * receipts record state) or only reads. A gateway retries these on another
 * router; anything else gets an error instead of a second, duplicate effect.
 */
export const IDEMPOTENT_TYPES: ReadonlySet<number> = new Set([
  FrameType.SEND,
  FrameType.RECEIPT,
  FrameType.DEVICES_GET,
  FrameType.PROFILES_GET,
  FrameType.CONVERSATIONS_GET,
  FrameType.RECEIPTS_GET,
  FrameType.BACKUP_KEY_GET,
]);

export interface RouterServiceDeps {
  store: Store;
  router: Router;
  groups: Groups;
  keys: Keys;
  limits: Limits;
  log: (message: string) => void;
}

export class RouterService {
  /** Requests being handled right now (a draining router waits for these). */
  inFlight = 0;
  handled = 0;

  constructor(private readonly deps: RouterServiceDeps) {}

  /** Handles one request from `sender`. Resolves with the frames to send back, possibly none. */
  async handle(sender: DeviceAddress, frame: Frame): Promise<Uint8Array> {
    this.inFlight++;
    try {
      let decoded: DecodedFrame | undefined;
      try {
        decoded = decodeFrame(frame);
      } catch (error) {
        if (error instanceof FrameError) return errorFrame(frame.id, ProtocolError_Code.BAD_REQUEST, error.message);
        throw error;
      }
      if (!decoded) return errorFrame(frame.id, ProtocolError_Code.UNKNOWN_TYPE, `unknown frame type ${frameTypeName(frame.type)}`);
      try {
        return await this.dispatch(sender, decoded);
      } catch (error) {
        return this.failure(sender, decoded.id, error);
      }
    } finally {
      this.inFlight--;
      this.handled++;
    }
  }

  private failure(sender: DeviceAddress, id: number, error: unknown): Uint8Array {
    if (error instanceof RequestError) return errorFrame(id, error.code, error.message, error.options);
    if (isUnavailable(error)) return errorFrame(id, ProtocolError_Code.OVERLOADED, "the database is unavailable", { retryAfterMs: 1_000 });
    this.deps.log(`[router] request from ${sender.accountId}/${sender.deviceId} failed: ${(error as Error).stack ?? error}`);
    return errorFrame(id, ProtocolError_Code.INTERNAL, "internal error; it's safe to retry");
  }

  private async dispatch(sender: DeviceAddress, decoded: DecodedFrame): Promise<Uint8Array> {
    const { store, router, groups, keys, limits } = this.deps;
    switch (decoded.type) {
      case FrameType.SEND: {
        const ack = await router.send(sender, decoded.message);
        return encodeMessage(FrameType.SEND_ACK, { msgId: decoded.message.msgId, convSeq: ack.convSeq, serverTimeMs: ack.serverTimeMs }, decoded.id);
      }
      case FrameType.RECEIPT:
        await router.receipt(sender, decoded.message);
        return encodeMessage(FrameType.OK, {}, decoded.id);
      case FrameType.TYPING:
        await router.typing(sender, decoded.message);
        return EMPTY; // best effort, never answered
      case FrameType.DEVICES_GET: {
        if (decoded.message.accountIds.length > limits.maxLookupItems) throw badRequest(`at most ${limits.maxLookupItems} accounts per request`);
        const accountIds = [...new Set(decoded.message.accountIds)];
        const devices = await store.devicesOf(accountIds);
        const signedLists = await store.deviceLists(accountIds);
        return encodeMessage(
          FrameType.DEVICES,
          {
            accounts: [...devices].map(([accountId, list]) => ({
              accountId,
              devices: list.map((device) => ({ deviceId: device.deviceId, signingKey: device.signingKey, name: device.name, createdMs: BigInt(device.createdAt.getTime()) })),
              signedList: signedLists.get(accountId),
            })),
          },
          decoded.id,
        );
      }
      case FrameType.PROFILES_GET: {
        const { usernames, accountIds } = decoded.message;
        if (usernames.length + accountIds.length > limits.maxLookupItems) throw badRequest(`at most ${limits.maxLookupItems} lookups per request`);
        return encodeMessage(FrameType.PROFILES, { profiles: await store.profiles(usernames, accountIds) }, decoded.id);
      }
      case FrameType.GROUP_CREATE:
        return encodeMessage(FrameType.CONVERSATION, conversationMessage(await groups.create(sender, decoded.message)), decoded.id);
      case FrameType.GROUP_UPDATE:
        return encodeMessage(FrameType.CONVERSATION, conversationMessage(await groups.update(sender, decoded.message)), decoded.id);
      case FrameType.CONVERSATIONS_GET: {
        const list = await groups.conversations(sender, decoded.message.conversationIds);
        return encodeMessage(FrameType.CONVERSATIONS, { conversations: list.map(conversationMessage) }, decoded.id);
      }
      case FrameType.RECEIPTS_GET: {
        const detail = await groups.receipts(sender, decoded.message.conversationId, decoded.message.msgId);
        return encodeMessage(
          FrameType.RECEIPTS,
          {
            recipients: detail.recipients,
            members: detail.members.map((member) => ({
              accountId: member.accountId,
              deliveredMs: BigInt(member.deliveredAt.getTime()),
              readMs: BigInt(member.readAt?.getTime() ?? 0),
            })),
          },
          decoded.id,
        );
      }
      case FrameType.KEYS_UPLOAD:
        return encodeMessage(FrameType.KEYS_STATUS, await keys.upload(sender, decoded.message), decoded.id);
      case FrameType.KEYS_GET:
        return encodeMessage(FrameType.KEY_BUNDLES, { bundles: await keys.bundles(decoded.message.devices) }, decoded.id);
      case FrameType.DEVICE_LIST_PUBLISH:
        await keys.publish(sender, decoded.message);
        return encodeMessage(FrameType.OK, {}, decoded.id);
      case FrameType.LINK_CREATE:
        return encodeMessage(FrameType.LINK_CODE, await keys.createLinkCode(sender), decoded.id);
      case FrameType.BACKUP_KEY_GET:
        return encodeMessage(FrameType.BACKUP_KEY, { key: await keys.backupKey(sender) }, decoded.id);
      default:
        throw badRequest(`${frameTypeName(decoded.type)} is sent by servers, not clients`);
    }
  }
}
