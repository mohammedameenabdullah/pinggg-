import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeFrame, FrameDecoder, FrameError, FrameType, frameTypeName, isFrameType } from "./frame.js";
import { Bye_Reason, Kind, ProtocolError_Code } from "./gen/ncp/v2/ncp_pb.js";
import { directConversationId, uuidv7 } from "./ids.js";
import { decodeFrame, encodeMessage } from "./messages.js";

function roundTrip(bytes: Uint8Array) {
  const frames = new FrameDecoder().push(bytes);
  assert.equal(frames.length, 1);
  const decoded = decodeFrame(frames[0]);
  assert.ok(decoded);
  return decoded;
}

describe("encodeMessage / decodeFrame", () => {
  it("round-trips a SEND with per-device ciphertexts and 64-bit ids", () => {
    const msgId = uuidv7();
    const conversationId = directConversationId(7n, 12n);
    const decoded = roundTrip(
      encodeMessage(
        FrameType.SEND,
        {
          msgId,
          conversationId,
          kind: Kind.MESSAGE,
          body: {
            case: "perDevice",
            value: {
              entries: [
                { accountId: 12n, deviceId: 1, ciphertext: Uint8Array.of(1, 2, 3) },
                { accountId: 2n ** 63n, deviceId: 0xffffffff, ciphertext: new Uint8Array(0) },
              ],
            },
          },
        },
        42,
      ),
    );
    assert.equal(decoded.type, FrameType.SEND);
    if (decoded.type !== FrameType.SEND) return;
    assert.equal(decoded.id, 42);
    assert.deepEqual(decoded.message.msgId, msgId);
    assert.deepEqual(decoded.message.conversationId, conversationId);
    assert.equal(decoded.message.body.case, "perDevice");
    if (decoded.message.body.case !== "perDevice") return;
    assert.equal(decoded.message.body.value.entries[1].accountId, 2n ** 63n);
    assert.equal(decoded.message.body.value.entries[1].deviceId, 0xffffffff);
  });

  it("round-trips an ERROR with mismatched-device details", () => {
    const decoded = roundTrip(
      encodeMessage(
        FrameType.ERROR,
        {
          code: ProtocolError_Code.MISMATCHED_DEVICES,
          message: "device list changed",
          details: { case: "mismatchedDevices", value: { missing: [{ accountId: 5n, deviceId: 3 }], extra: [] } },
        },
        9,
      ),
    );
    assert.equal(decoded.type, FrameType.ERROR);
    if (decoded.type !== FrameType.ERROR) return;
    assert.equal(decoded.message.code, ProtocolError_Code.MISMATCHED_DEVICES);
    assert.equal(decoded.message.details.case, "mismatchedDevices");
  });

  it("encodes frames with empty payloads compactly", () => {
    const bytes = encodeMessage(FrameType.CAUGHT_UP, {});
    assert.equal(bytes.length, 10); // header only
    assert.equal(roundTrip(bytes).type, FrameType.CAUGHT_UP);
  });

  it("round-trips an enum-carrying BYE", () => {
    const decoded = roundTrip(encodeMessage(FrameType.BYE, { reason: Bye_Reason.SERVER_SHUTDOWN, retryAfterMs: 1234 }));
    assert.equal(decoded.type, FrameType.BYE);
    if (decoded.type !== FrameType.BYE) return;
    assert.equal(decoded.message.reason, Bye_Reason.SERVER_SHUTDOWN);
    assert.equal(decoded.message.retryAfterMs, 1234);
  });

  it("returns undefined for frame types this version doesn't know", () => {
    const [frame] = new FrameDecoder().push(encodeFrame(0x6a, 3, Uint8Array.of(1)));
    assert.equal(decodeFrame(frame), undefined);
    assert.equal(isFrameType(0x6a), false);
    assert.equal(frameTypeName(0x6a), "0x6a");
  });

  it("rejects a payload that isn't valid protobuf", () => {
    const [frame] = new FrameDecoder().push(encodeFrame(FrameType.SEND, 1, Uint8Array.of(0x0a, 0xff)));
    assert.throws(() => decodeFrame(frame), (error: FrameError) => error.code === "BAD_FRAME");
  });

  it("names every frame type in the spec", () => {
    for (const [name, code] of Object.entries(FrameType)) assert.equal(frameTypeName(code), name);
  });
});
