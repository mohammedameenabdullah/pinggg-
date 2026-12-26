/**
 * A browser device's storage, in IndexedDB: its identity, its client state
 * (messages, queues, keys and sessions), and partial media blobs.
 *
 * "Store, then acknowledge" (SPEC.md §5.3) needs a save that doesn't resolve
 * until the data would survive a crash. IndexedDB's default durability lets a
 * browser report a transaction complete before it reaches the disk (Chrome's
 * "relaxed" mode), so every write here asks for `durability: "strict"`: the
 * transaction completes only after the data is flushed, like the fsync in the
 * Node client's FileStore.
 *
 * Like the command-line client's files, nothing here is encrypted at rest: a
 * browser has no OS keychain to hold a key for it. Anyone who can read this
 * browser profile can read the chats and act as this device.
 */
import { parseIdentity, serializeIdentity, type Identity, type SerializedIdentity } from "../identity.js";
import type { MediaFiles } from "../media.js";
import { emptyState, type ClientState, type ClientStore } from "../store.js";

const VERSION = 1;
const DEVICE = "device"; // "identity" → SerializedIdentity, "state" → ClientState as JSON
const MEDIA = "media"; // [name, -1] → {ends}, [name, i] → chunk i

const STRICT: IDBTransactionOptions = { durability: "strict" };

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function completion(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

/** One browser profile's device: open it once per page, and close it before deleting it. */
export class DeviceDatabase {
  private constructor(
    readonly db: IDBDatabase,
    readonly name: string,
  ) {}

  static async open(name = "ncp-device"): Promise<DeviceDatabase> {
    const open = indexedDB.open(name, VERSION);
    open.onupgradeneeded = () => {
      open.result.createObjectStore(DEVICE);
      open.result.createObjectStore(MEDIA);
    };
    const db = await request(open);
    return new DeviceDatabase(db, name);
  }

  async identity(): Promise<Identity | null> {
    const stored = (await request(this.db.transaction(DEVICE).objectStore(DEVICE).get("identity"))) as SerializedIdentity | undefined;
    return stored ? parseIdentity(stored) : null;
  }

  async saveIdentity(identity: Identity): Promise<void> {
    const tx = this.db.transaction(DEVICE, "readwrite", STRICT);
    tx.objectStore(DEVICE).put(serializeIdentity(identity), "identity");
    await completion(tx);
  }

  /** Forgets this device on this browser: identity, chats, keys, and partial files. */
  async destroy(): Promise<void> {
    this.db.close();
    await request(indexedDB.deleteDatabase(this.name));
  }
}

/**
 * The client's state as one JSON record, rewritten on every save. Saves are
 * serialised, and each captures its snapshot when called (as in FileStore).
 */
export class IndexedDbStore implements ClientStore {
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly device: DeviceDatabase) {}

  async load(): Promise<ClientState> {
    const stored = (await request(this.device.db.transaction(DEVICE).objectStore(DEVICE).get("state"))) as string | undefined;
    return stored ? { ...emptyState(), ...(JSON.parse(stored) as ClientState) } : emptyState();
  }

  save(state: ClientState): Promise<void> {
    const snapshot = JSON.stringify(state);
    const write = this.writes.then(async () => {
      const tx = this.device.db.transaction(DEVICE, "readwrite", STRICT);
      tx.objectStore(DEVICE).put(snapshot, "state");
      await completion(tx);
    });
    this.writes = write.catch(() => {});
    return write;
  }
}

interface MediaMeta {
  /** End offset of each chunk, so a read fetches only the chunks it overlaps. */
  ends: number[];
}

/** Partial blobs as numbered chunks, so a transfer survives closing the tab. */
export class IndexedDbMediaFiles implements MediaFiles {
  constructor(private readonly device: DeviceDatabase) {}

  private async meta(name: string): Promise<MediaMeta | undefined> {
    return (await request(this.device.db.transaction(MEDIA).objectStore(MEDIA).get([name, -1]))) as MediaMeta | undefined;
  }

  async size(name: string): Promise<number | null> {
    const meta = await this.meta(name);
    return meta ? (meta.ends.at(-1) ?? 0) : null;
  }

  async read(name: string, offset: number, length: number): Promise<Uint8Array> {
    const meta = await this.meta(name);
    if (!meta) throw new Error(`no media file ${name}`);
    const end = Math.min(offset + length, meta.ends.at(-1) ?? 0);
    const out = new Uint8Array(Math.max(0, end - offset));
    if (!out.length) return out;
    const store = this.device.db.transaction(MEDIA).objectStore(MEDIA);
    let index = meta.ends.findIndex((chunkEnd) => chunkEnd > offset);
    while (index >= 0 && index < meta.ends.length) {
      const chunkStart = index === 0 ? 0 : meta.ends[index - 1];
      if (chunkStart >= end) break;
      const chunk = (await request(store.get([name, index]))) as Uint8Array;
      const from = Math.max(offset, chunkStart);
      const to = Math.min(end, meta.ends[index]);
      out.set(chunk.subarray(from - chunkStart, to - chunkStart), from - offset);
      index++;
    }
    return out;
  }

  async append(name: string, data: Uint8Array): Promise<void> {
    const tx = this.device.db.transaction(MEDIA, "readwrite", STRICT);
    const store = tx.objectStore(MEDIA);
    const meta = ((await request(store.get([name, -1]))) as MediaMeta | undefined) ?? { ends: [] };
    store.put(data.slice(), [name, meta.ends.length]);
    store.put({ ends: [...meta.ends, (meta.ends.at(-1) ?? 0) + data.length] }, [name, -1]);
    await completion(tx);
  }

  async remove(name: string): Promise<void> {
    const tx = this.device.db.transaction(MEDIA, "readwrite", STRICT);
    tx.objectStore(MEDIA).delete(IDBKeyRange.bound([name, -1], [name, Number.MAX_SAFE_INTEGER]));
    await completion(tx);
  }
}

/** A file the user picked, read a slice at a time (it's never all in memory). */
export const blobSource = (blob: Blob) => ({
  size: blob.size,
  read: async (offset: number, length: number) => new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer()),
});
