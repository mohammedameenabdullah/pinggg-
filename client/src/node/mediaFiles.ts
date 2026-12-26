/**
 * Media on disk for Node clients: partial blobs in a directory (so uploads and
 * downloads resume after a restart), files read in pieces as blob sources,
 * and decrypted files written out.
 */
import { createWriteStream } from "node:fs";
import { mkdir, open, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { BlobSource } from "../crypto/media.js";
import type { MediaFiles } from "../media.js";

const SAFE_NAME = /^[A-Za-z0-9_.-]+$/;

export class DirectoryMediaFiles implements MediaFiles {
  constructor(readonly directory: string) {}

  private file(name: string): string {
    if (!SAFE_NAME.test(name)) throw new Error(`not a media file name: ${name}`);
    return path.join(this.directory, name);
  }

  async size(name: string): Promise<number | null> {
    try {
      return (await stat(this.file(name))).size;
    } catch {
      return null;
    }
  }

  async read(name: string, offset: number, length: number): Promise<Uint8Array> {
    const handle = await open(this.file(name), "r");
    try {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }

  /** Appends and flushes to disk, so the size seen after a crash is never more than what was really written. */
  async append(name: string, data: Uint8Array): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    const handle = await open(this.file(name), "a");
    try {
      await handle.write(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  async remove(name: string): Promise<void> {
    await rm(this.file(name), { force: true });
  }
}

/** A file on disk as a BlobSource, read a piece at a time. */
export async function fileSource(file: string): Promise<BlobSource> {
  const { size } = await stat(file);
  return {
    size,
    async read(offset, length) {
      const handle = await open(file, "r");
      try {
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, offset);
        return buffer.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    },
  };
}

/** Writes a decrypted file, in order, to `file`; `done()` waits until it's all on disk. */
export function fileSink(file: string): { write: (chunk: Uint8Array) => Promise<void>; done: () => Promise<void>; abort: () => Promise<void> } {
  const stream = createWriteStream(file, { flags: "wx" });
  const failed = new Promise<never>((_, reject) => stream.once("error", reject));
  failed.catch(() => {});
  return {
    write: (chunk) => Promise.race([failed, new Promise<void>((resolve) => (stream.write(chunk) ? resolve() : stream.once("drain", () => resolve())))]),
    done: () => Promise.race([failed, new Promise<void>((resolve) => stream.end(() => resolve()))]),
    abort: async () => {
      stream.destroy();
      await rm(file, { force: true });
    },
  };
}
