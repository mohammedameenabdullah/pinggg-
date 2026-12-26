import { ProtocolError_Code, type PayloadInit, type FrameType } from "@network-chat/protocol";

type ErrorDetails = PayloadInit<typeof FrameType.ERROR>["details"];

/** A request that fails without ending the connection: answered with an ERROR frame (SPEC.md §9). */
export class RequestError extends Error {
  constructor(
    readonly code: ProtocolError_Code,
    message: string,
    readonly options: { retryAfterMs?: number; details?: ErrorDetails } = {},
  ) {
    super(message);
    this.name = "RequestError";
  }
}

export const badRequest = (message: string) => new RequestError(ProtocolError_Code.BAD_REQUEST, message);
