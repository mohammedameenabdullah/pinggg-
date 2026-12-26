/**
 * Client state in a JSON file, written crash-safely: write a temporary file,
 * fsync it, then rename it over the old one. A rename within one directory is
 * atomic, so after a crash the file holds either the old state or the new one,
 * never half of each. That's what makes "store, then acknowledge" safe.
 *
 * Saves are serialised. The client saves from several places at once (a batch
 * of deliveries, a receipt queue, a group change), and two writers sharing one
 * temporary file would rename it out from under each other. Each save captures
 * its snapshot when called, and the writes happen strictly in call order.
 *
 * Rewriting the whole file on every save is fine for a command-line client.
 * A real app would use SQLite (or IndexedDB in a browser) and write
 * incrementally.
 */
import { mkdir, open, readFile, rename } from "node:fs/promises";
import path from "node:path";
import { emptyState, type ClientState, type ClientStore } from "../store.js";

export class FileStore implements ClientStore {
  private writes: Promise<void> = Promise.resolve();

  constructor(readonly file: string) {}

  async load(): Promise<ClientState> {
    try {
      return { ...emptyState(), ...(JSON.parse(await readFile(this.file, "utf8")) as ClientState) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
      throw error;
    }
  }

  save(state: ClientState): Promise<void> {
    const snapshot = JSON.stringify(state); // now, not when the write gets its turn
    const write = this.writes.then(() => this.write(snapshot));
    this.writes = write.catch(() => {}); // one failed write mustn't block the ones after it
    return write;
  }

  private async write(snapshot: string): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.tmp`;
    const handle = await open(temporary, "w");
    try {
      await handle.writeFile(snapshot);
      await handle.sync(); // on disk before it replaces the old file
    } finally {
      await handle.close();
    }
    await rename(temporary, this.file);
  }
}
