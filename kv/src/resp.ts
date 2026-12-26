/**
 * RESP2, the Redis serialization protocol
 * (https://redis.io/docs/latest/develop/reference/protocol-spec/).
 *
 *   +OK\r\n               status (simple string)     -ERR message\r\n    error
 *   :42\r\n               integer                    $5\r\nhello\r\n    bulk string ($-1\r\n is null)
 *   *2\r\n<two replies>   array (*-1\r\n is null)
 *
 * A client sends each command as an array of bulk strings. Replies come back in
 * the order the commands were sent, and that is what makes pipelining work: a
 * client can write a hundred commands before reading anything and match the
 * replies up by position. Like NCP frames (protocol/SPEC.md §2), RESP travels
 * on a TCP byte stream, so one read can hold half a reply or several: the
 * parser keeps the bytes of an unfinished reply until the rest arrives.
 *
 * Bulk strings are bytes. The server decodes them as latin1 (one character per
 * byte), so it hands back exactly the bytes it was given; the client decodes
 * them as UTF-8, because everything the relay stores is text.
 */

/** A parsed reply. Status replies arrive as plain strings. */
export type Reply = string | number | null | RespError | Reply[];

/** An error reply ("-ERR …"). Inside a pipeline or EXEC it's a value, not a failure of the whole batch. */
export class RespError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RespError";
  }

  /** The first word: ERR, WRONGTYPE, EXECABORT, NOAUTH… */
  get code(): string {
    return this.message.split(" ", 1)[0];
  }
}

/** The stream broke the rules. The connection can't be trusted any more: close it. */
export class RespProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RespProtocolError";
  }
}

/** A status reply ("+OK"), as opposed to a bulk string that happens to hold the same text. */
export class Status {
  constructor(readonly value: string) {}
}

export const OK = new Status("OK");

/** What a server sends: a reply, where strings are bulk strings and statuses are Status. */
export type ServerReply = string | number | null | RespError | Status | ServerReply[];

export type Arg = string | number | bigint;

const CRLF = Buffer.from("\r\n");

/** A command as an array of bulk strings, UTF-8 encoded. */
export function encodeCommand(args: readonly Arg[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`)];
  for (const arg of args) {
    const bytes = Buffer.from(String(arg), "utf8");
    parts.push(Buffer.from(`$${bytes.length}\r\n`), bytes, CRLF);
  }
  return Buffer.concat(parts);
}

/** A reply for the server to write with the latin1 encoding (so each character is one byte). */
export function encodeReply(reply: ServerReply): string {
  if (reply === null) return "$-1\r\n";
  if (typeof reply === "string") return `$${reply.length}\r\n${reply}\r\n`;
  if (typeof reply === "number") return `:${reply}\r\n`;
  if (reply instanceof Status) return `+${reply.value}\r\n`;
  if (reply instanceof RespError) return `-${reply.message.replace(/[\r\n]+/g, " ")}\r\n`;
  let out = `*${reply.length}\r\n`;
  for (const item of reply) out += encodeReply(item);
  return out;
}

export interface ParserOptions {
  /** "latin1" on the server (bytes in, the same bytes out), "utf8" in clients. */
  encoding: "latin1" | "utf8";
  /** Accept inline commands, a line of space-separated words, as typed into telnet (servers only). */
  inline?: boolean;
  maxBulkBytes?: number;
  maxArrayLength?: number;
}

const EMPTY = Buffer.alloc(0);
const MAX_LINE = 64 * 1024;
const MAX_DEPTH = 32;

/**
 * Turns a byte stream into replies (or, on a server, commands). Feed it every
 * chunk in order; it returns what each chunk completes. After it throws a
 * RespProtocolError the stream is unusable: close the connection.
 */
export class RespParser {
  private buffer: Buffer = EMPTY;
  /**
   * Set when the stream broke the rules after some complete replies in the
   * same read: push() returns those first, so they're still answered, and
   * throws this on the next call.
   */
  failure: RespProtocolError | null = null;
  private readonly maxBulkBytes: number;
  private readonly maxArrayLength: number;

  constructor(private readonly options: ParserOptions) {
    this.maxBulkBytes = options.maxBulkBytes ?? 64 * 1024 * 1024;
    this.maxArrayLength = options.maxArrayLength ?? 1024 * 1024;
  }

  /** Bytes received that don't complete a reply yet. */
  get buffered(): number {
    return this.buffer.length;
  }

  push(chunk: Buffer): Reply[] {
    if (this.failure) throw this.failure;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const replies: Reply[] = [];
    let offset = 0;
    while (offset < this.buffer.length) {
      let parsed;
      try {
        parsed = this.parse(offset, 0);
      } catch (error) {
        if (!(error instanceof RespProtocolError) || replies.length === 0) throw error;
        this.failure = error;
        return replies;
      }
      if (!parsed) break; // the rest hasn't arrived yet
      replies.push(parsed.value);
      offset = parsed.next;
    }
    this.buffer = offset >= this.buffer.length ? EMPTY : this.buffer.subarray(offset);
    return replies;
  }

  /** Index of the "\r\n" ending the line that starts at `offset`, or -1 if it hasn't arrived. */
  private lineEnd(offset: number): number {
    const end = this.buffer.indexOf(CRLF, offset);
    if (end === -1 && this.buffer.length - offset > MAX_LINE) throw new RespProtocolError("line too long");
    return end;
  }

  private integer(start: number, end: number): number {
    const text = this.buffer.toString("latin1", start, end);
    if (!/^-?\d{1,15}$/.test(text)) throw new RespProtocolError(`bad integer "${text.slice(0, 20)}"`);
    return Number(text);
  }

  private parse(offset: number, depth: number): { value: Reply; next: number } | null {
    if (depth > MAX_DEPTH) throw new RespProtocolError("replies nested too deeply");
    const type = this.buffer[offset];
    if (type === undefined) return null;
    if (type !== 0x2a && this.options.inline && depth === 0 && ![0x2b, 0x2d, 0x3a, 0x24].includes(type)) return this.inline(offset);
    const end = this.lineEnd(offset);
    if (end === -1) return null;
    const { encoding } = this.options;
    switch (type) {
      case 0x2b: // + status
        return { value: this.buffer.toString(encoding, offset + 1, end), next: end + 2 };
      case 0x2d: // - error
        return { value: new RespError(this.buffer.toString(encoding, offset + 1, end)), next: end + 2 };
      case 0x3a: // : integer
        return { value: this.integer(offset + 1, end), next: end + 2 };
      case 0x24: {
        // $ bulk string
        const length = this.integer(offset + 1, end);
        if (length === -1) return { value: null, next: end + 2 };
        if (length < 0 || length > this.maxBulkBytes) throw new RespProtocolError(`invalid bulk length ${length}`);
        const start = end + 2;
        if (this.buffer.length < start + length + 2) return null;
        if (this.buffer[start + length] !== 0x0d || this.buffer[start + length + 1] !== 0x0a) {
          throw new RespProtocolError("bulk string not followed by CRLF");
        }
        return { value: this.buffer.toString(encoding, start, start + length), next: start + length + 2 };
      }
      case 0x2a: {
        // * array
        const count = this.integer(offset + 1, end);
        if (count === -1) return { value: null, next: end + 2 };
        if (count < 0 || count > this.maxArrayLength) throw new RespProtocolError(`invalid array length ${count}`);
        const items: Reply[] = [];
        let next = end + 2;
        for (let i = 0; i < count; i++) {
          const item = this.parse(next, depth + 1);
          if (!item) return null;
          items.push(item.value);
          next = item.next;
        }
        return { value: items, next };
      }
      default:
        throw new RespProtocolError(`unexpected byte 0x${type.toString(16).padStart(2, "0")}`);
    }
  }

  /** An inline command: words separated by spaces, ended by "\n" (telnet sends "\r\n"). */
  private inline(offset: number): { value: Reply; next: number } | null {
    const end = this.buffer.indexOf(0x0a, offset);
    if (end === -1) {
      if (this.buffer.length - offset > MAX_LINE) throw new RespProtocolError("inline command too long");
      return null;
    }
    const words = this.buffer.toString(this.options.encoding, offset, end).trim().split(/\s+/).filter(Boolean);
    return { value: words, next: end + 1 };
  }
}
