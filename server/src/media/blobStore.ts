/**
 * Where blob bytes live: one file per blob, at `<root>/xx/<id in hex>`, where
 * `xx` is the id's first byte so no single directory grows huge.
 *
 * Uploads write at explicit offsets, so a chunk resent after a failure just
 * overwrites the same bytes. A blob keeps its path once finished: "finished"
 * is a column in the database, never a rename, so a crash between the two
 * steps can't leave a blob the database can't find (finishing is simply done
 * again).
 *
 * To run media servers on several machines, put an S3-compatible store behind
 * this class; nothing above it would change.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rm, truncate, type FileHandle } from "node:fs/promises";
import path from "node:path";

export class DiskBlobStore {
  constructor(readonly root: string) {}

  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true });
  }

  path(id: Uint8Array): string {
    const hex = Buffer.from(id).toString("hex");
    return path.join(this.root, hex.slice(0, 2), hex);
  }

  /** An empty file for a new upload. */
  async create(id: Uint8Array): Promise<void> {
    const file = this.path(id);
    await mkdir(path.dirname(file), { recursive: true });
    await (await open(file, "wx")).close();
  }

  /** The blob's file, for writing at offsets. */
  openForWriting(id: Uint8Array): Promise<FileHandle> {
    return open(this.path(id), "r+");
  }

  /** Cuts a blob back to `length` bytes: drops a chunk that failed its checksum, or that went past the end. */
  truncate(id: Uint8Array, length: bigint): Promise<void> {
    return truncate(this.path(id), Number(length));
  }

  /** SHA-256 of the first `length` bytes. */
  async digest(id: Uint8Array, length: bigint): Promise<Buffer> {
    const hash = createHash("sha256");
    if (length > 0n) for await (const chunk of createReadStream(this.path(id), { start: 0, end: Number(length) - 1 })) hash.update(chunk as Buffer);
    return hash.digest();
  }

  async remove(id: Uint8Array): Promise<void> {
    await rm(this.path(id), { force: true });
  }
}
