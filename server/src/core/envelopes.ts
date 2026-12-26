/**
 * Building stored envelopes. A shared body (a group message, a membership
 * notice) is encoded once as the protobuf field it becomes in an Envelope and
 * stored as a payload; each device's inbox entry holds just the header. Since
 * protobuf messages can be concatenated, header + body bytes is a complete
 * Envelope, and the server never decodes or re-encodes either (SPEC.md §5.6).
 */
import { create, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { BinaryWriter, WireType } from "@bufbuild/protobuf/wire";
import { EnvelopeSchema, SystemNoticeSchema } from "@network-chat/protocol";

type EnvelopeInit = MessageInitShape<typeof EnvelopeSchema>;

/** An envelope; with no body, it's a header for a shared payload. */
export function encodeEnvelope(init: EnvelopeInit): Uint8Array {
  return toBinary(EnvelopeSchema, create(EnvelopeSchema, init));
}

/** Envelope field 8 (`ciphertext`), ready to append to a header. */
export function ciphertextBody(ciphertext: Uint8Array): Uint8Array {
  return new BinaryWriter().tag(8, WireType.LengthDelimited).bytes(ciphertext).finish();
}

/** Envelope field 10 (`system`), ready to append to a header. */
export function systemBody(notice: MessageInitShape<typeof SystemNoticeSchema>): Uint8Array {
  return new BinaryWriter().tag(10, WireType.LengthDelimited).bytes(toBinary(SystemNoticeSchema, create(SystemNoticeSchema, notice))).finish();
}
