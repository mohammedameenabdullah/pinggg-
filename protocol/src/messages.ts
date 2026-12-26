/**
 * Frame type ↔ protobuf payload. `encodeMessage` builds a whole frame from a
 * plain object; `decodeFrame` turns a frame into a typed, discriminated union
 * that a `switch (decoded.type)` can narrow.
 */
import { create, fromBinary, toBinary, type DescMessage, type MessageInitShape, type MessageShape } from "@bufbuild/protobuf";
import { encodeFrame, FrameError, FrameType, frameTypeName, isFrameType, type Frame } from "./frame.js";
import * as pb from "./gen/ncp/v2/ncp_pb.js";

const schemas = {
  [FrameType.HELLO]: pb.HelloSchema,
  [FrameType.WELCOME]: pb.WelcomeSchema,
  [FrameType.AUTH]: pb.AuthSchema,
  [FrameType.AUTH_OK]: pb.AuthOkSchema,
  [FrameType.PING]: pb.PingSchema,
  [FrameType.PONG]: pb.PongSchema,
  [FrameType.BYE]: pb.ByeSchema,
  [FrameType.SEND]: pb.SendSchema,
  [FrameType.SEND_ACK]: pb.SendAckSchema,
  [FrameType.DELIVER]: pb.DeliverSchema,
  [FrameType.DELIVER_ACK]: pb.DeliverAckSchema,
  [FrameType.CAUGHT_UP]: pb.CaughtUpSchema,
  [FrameType.RECEIPT]: pb.ReceiptSchema,
  [FrameType.PRESENCE_SUBSCRIBE]: pb.PresenceSubscribeSchema,
  [FrameType.PRESENCE]: pb.PresenceSchema,
  [FrameType.TYPING]: pb.TypingSchema,
  [FrameType.TYPING_NOTICE]: pb.TypingNoticeSchema,
  [FrameType.DEVICES_GET]: pb.DevicesGetSchema,
  [FrameType.DEVICES]: pb.DevicesSchema,
  [FrameType.PROFILES_GET]: pb.ProfilesGetSchema,
  [FrameType.PROFILES]: pb.ProfilesSchema,
  [FrameType.GROUP_CREATE]: pb.GroupCreateSchema,
  [FrameType.CONVERSATION]: pb.ConversationSchema,
  [FrameType.GROUP_UPDATE]: pb.GroupUpdateSchema,
  [FrameType.CONVERSATIONS_GET]: pb.ConversationsGetSchema,
  [FrameType.CONVERSATIONS]: pb.ConversationsSchema,
  [FrameType.RECEIPTS_GET]: pb.ReceiptsGetSchema,
  [FrameType.RECEIPTS]: pb.ReceiptsSchema,
  [FrameType.KEYS_UPLOAD]: pb.KeysUploadSchema,
  [FrameType.KEYS_STATUS]: pb.KeysStatusSchema,
  [FrameType.KEYS_GET]: pb.KeysGetSchema,
  [FrameType.KEY_BUNDLES]: pb.KeyBundlesSchema,
  [FrameType.DEVICE_LIST_PUBLISH]: pb.DeviceListPublishSchema,
  [FrameType.LINK_CREATE]: pb.LinkCreateSchema,
  [FrameType.LINK_CODE]: pb.LinkCodeSchema,
  [FrameType.BACKUP_KEY_GET]: pb.BackupKeyGetSchema,
  [FrameType.BACKUP_KEY]: pb.BackupKeySchema,
  [FrameType.MEDIA_TOKEN_GET]: pb.MediaTokenGetSchema,
  [FrameType.MEDIA_TOKEN]: pb.MediaTokenSchema,
  [FrameType.OK]: pb.OkSchema,
  [FrameType.ERROR]: pb.ProtocolErrorSchema,
} as const satisfies Record<FrameType, DescMessage>;

type Schemas = typeof schemas;

/** The decoded payload of a frame type, e.g. PayloadOf<typeof FrameType.SEND> is a Send. */
export type PayloadOf<T extends FrameType> = MessageShape<Schemas[T]>;
/** What encodeMessage accepts for a frame type: a partial plain object. */
export type PayloadInit<T extends FrameType> = MessageInitShape<Schemas[T]>;

export type DecodedFrame = { [T in FrameType]: { type: T; id: number; message: PayloadOf<T> } }[FrameType];

/** Builds a complete frame. `id` correlates requests and responses (0 for pushes). */
export function encodeMessage<T extends FrameType>(type: T, message: PayloadInit<T>, id = 0): Uint8Array<ArrayBuffer> {
  const schema: Schemas[T] = schemas[type];
  return encodeFrame(type, id, toBinary(schema, create(schema, message)));
}

/**
 * Decodes a frame's payload. Returns undefined for frame types this version
 * doesn't know (the caller decides whether that's an error, see SPEC.md
 * §3). Throws FrameError BAD_FRAME when a known type's payload isn't valid.
 */
export function decodeFrame(frame: Frame): DecodedFrame | undefined {
  if (!isFrameType(frame.type)) return undefined;
  try {
    const message = fromBinary(schemas[frame.type] as DescMessage, frame.payload);
    return { type: frame.type, id: frame.id, message } as DecodedFrame;
  } catch (error) {
    throw new FrameError("BAD_FRAME", `${frameTypeName(frame.type)} payload doesn't decode: ${(error as Error).message}`);
  }
}
