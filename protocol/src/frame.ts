/**
 * NCP/2 framing (protocol/SPEC.md §2).
 *
 *   [length u32][type u8][flags u8][id u32][payload …]      all big-endian
 *
 * `length` counts every byte after itself: 6 + the payload. TCP delivers a byte
 * stream, not messages, so a single read can hold part of a frame, one frame,
 * or several. FrameDecoder keeps the bytes it hasn't used yet and returns every
 * complete frame. Throwing the leftover bytes away would lose any frame that
 * arrives in the same read as the end of another.
 *
 * Works on plain Uint8Array (no Node Buffer), so browsers can use it too.
 */

export const LENGTH_BYTES = 4;
/** length + type + flags + id */
export const HEADER_BYTES = 10;
/** Largest whole frame (length field included) unless a peer announces otherwise. */
export const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024;

export const FrameType = {
  HELLO: 0x01,
  WELCOME: 0x02,
  AUTH: 0x03,
  AUTH_OK: 0x04,
  PING: 0x05,
  PONG: 0x06,
  BYE: 0x07,
  SEND: 0x10,
  SEND_ACK: 0x11,
  DELIVER: 0x12,
  DELIVER_ACK: 0x13,
  CAUGHT_UP: 0x14,
  RECEIPT: 0x15,
  PRESENCE_SUBSCRIBE: 0x20,
  PRESENCE: 0x21,
  TYPING: 0x22,
  TYPING_NOTICE: 0x23,
  DEVICES_GET: 0x30,
  DEVICES: 0x31,
  PROFILES_GET: 0x32,
  PROFILES: 0x33,
  GROUP_CREATE: 0x40,
  CONVERSATION: 0x41,
  GROUP_UPDATE: 0x42,
  CONVERSATIONS_GET: 0x43,
  CONVERSATIONS: 0x44,
  RECEIPTS_GET: 0x45,
  RECEIPTS: 0x46,
  KEYS_UPLOAD: 0x50,
  KEYS_STATUS: 0x51,
  KEYS_GET: 0x52,
  KEY_BUNDLES: 0x53,
  DEVICE_LIST_PUBLISH: 0x54,
  LINK_CREATE: 0x55,
  LINK_CODE: 0x56,
  BACKUP_KEY_GET: 0x57,
  BACKUP_KEY: 0x58,
  MEDIA_TOKEN_GET: 0x60,
  MEDIA_TOKEN: 0x61,
  OK: 0x7e,
  ERROR: 0x7f,
} as const;

export type FrameType = (typeof FrameType)[keyof typeof FrameType];

const FRAME_TYPE_NAMES = new Map<number, string>(Object.entries(FrameType).map(([name, code]) => [code, name]));

export function isFrameType(code: number): code is FrameType {
  return FRAME_TYPE_NAMES.has(code);
}

/** "SEND", or "0x9a" for codes this version doesn't know. */
export function frameTypeName(code: number): string {
  return FRAME_TYPE_NAMES.get(code) ?? `0x${code.toString(16).padStart(2, "0")}`;
}

export interface Frame {
  type: number;
  flags: number;
  id: number;
  payload: Uint8Array;
}

/** A violation of the framing rules. Always fatal for the connection. */
export class FrameError extends Error {
  constructor(
    readonly code: "BAD_FRAME" | "FRAME_TOO_LARGE",
    message: string,
  ) {
    super(message);
    this.name = "FrameError";
  }
}

const EMPTY = new Uint8Array(0);

export function encodeFrame(type: number, id: number, payload: Uint8Array = EMPTY, flags = 0): Uint8Array<ArrayBuffer> {
  if (!Number.isInteger(type) || type < 0 || type > 0xff) throw new RangeError(`frame type out of range: ${type}`);
  if (!Number.isInteger(flags) || flags < 0 || flags > 0xff) throw new RangeError(`frame flags out of range: ${flags}`);
  if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) throw new RangeError(`frame id out of range: ${id}`);
  const frame = new Uint8Array(HEADER_BYTES + payload.length);
  const view = new DataView(frame.buffer);
  view.setUint32(0, HEADER_BYTES - LENGTH_BYTES + payload.length);
  view.setUint8(4, type);
  view.setUint8(5, flags);
  view.setUint32(6, id);
  frame.set(payload, HEADER_BYTES);
  return frame;
}

/**
 * Turns a byte stream into frames. Feed it every chunk a socket reads, in
 * order; it returns the frames each chunk completes.
 *
 * Memory stays bounded: an incomplete frame is kept only after its length has
 * been checked against `maxFrameBytes`, so a peer can't make it buffer more
 * than one maximum-size frame (plus the chunk being read).
 *
 * After it throws a FrameError the stream can't be trusted any more, so every
 * later call throws as well: close the connection.
 */
export class FrameDecoder {
  private buffer = new Uint8Array(0);
  private start = 0; // first unconsumed byte
  private end = 0; // one past the last buffered byte
  private failure: FrameError | null = null;

  constructor(readonly maxFrameBytes: number = DEFAULT_MAX_FRAME_BYTES) {
    if (maxFrameBytes < HEADER_BYTES) throw new RangeError("maxFrameBytes is smaller than a frame header");
  }

  /** Bytes received but not yet returned as part of a frame. */
  get buffered(): number {
    return this.end - this.start;
  }

  push(chunk: Uint8Array): Frame[] {
    if (this.failure) throw this.failure;
    this.append(chunk);
    const frames: Frame[] = [];
    try {
      while (this.end - this.start >= LENGTH_BYTES) {
        const view = new DataView(this.buffer.buffer, this.buffer.byteOffset + this.start, this.end - this.start);
        const length = view.getUint32(0);
        if (length < HEADER_BYTES - LENGTH_BYTES) {
          throw new FrameError("BAD_FRAME", `frame length ${length} is shorter than the ${HEADER_BYTES - LENGTH_BYTES}-byte header`);
        }
        if (LENGTH_BYTES + length > this.maxFrameBytes) {
          throw new FrameError("FRAME_TOO_LARGE", `frame of ${LENGTH_BYTES + length} bytes exceeds the ${this.maxFrameBytes}-byte limit`);
        }
        if (this.end - this.start < LENGTH_BYTES + length) break; // the rest hasn't arrived yet
        const type = view.getUint8(4);
        const flags = view.getUint8(5);
        const id = view.getUint32(6);
        if (flags !== 0) throw new FrameError("BAD_FRAME", `unknown flags 0x${flags.toString(16)} on ${frameTypeName(type)}`);
        // Copy the payload out so the buffer can be reused without aliasing it.
        const payload = this.buffer.slice(this.start + HEADER_BYTES, this.start + LENGTH_BYTES + length);
        frames.push({ type, flags, id, payload });
        this.start += LENGTH_BYTES + length;
      }
    } catch (error) {
      if (error instanceof FrameError) this.failure = error;
      throw error;
    }
    if (this.start === this.end) this.start = this.end = 0;
    return frames;
  }

  private append(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    if (this.end + chunk.length > this.buffer.length) {
      const live = this.end - this.start;
      if (live + chunk.length <= this.buffer.length) {
        this.buffer.copyWithin(0, this.start, this.end); // room exists: slide unconsumed bytes to the front
      } else {
        const grown = new Uint8Array(Math.max(live + chunk.length, this.buffer.length * 2, 4096));
        grown.set(this.buffer.subarray(this.start, this.end));
        this.buffer = grown;
      }
      this.start = 0;
      this.end = live;
    }
    this.buffer.set(chunk, this.end);
    this.end += chunk.length;
  }
}
