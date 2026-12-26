import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { emptyState } from "../store.js";
import { FileStore } from "./fileStore.js";

describe("FileStore", () => {
  let directory: string;
  before(async () => (directory = await mkdtemp(path.join(tmpdir(), "ncp-store-"))));
  after(() => rm(directory, { recursive: true, force: true }));

  it("survives many saves at once, and keeps the last one", async () => {
    // The client saves from several places at once. Unserialised, two writers would rename the
    // shared temporary file out from under each other (ENOENT).
    const store = new FileStore(path.join(directory, "concurrent.json"));
    const state = emptyState();
    const saves: Promise<void>[] = [];
    for (let i = 1; i <= 50; i++) {
      state.highWaterSeq = String(i);
      saves.push(store.save(state));
    }
    await Promise.all(saves);
    assert.equal((await store.load()).highWaterSeq, "50");
  });

  it("writes the state as it was when save was called, not later", async () => {
    const store = new FileStore(path.join(directory, "snapshot.json"));
    const state = emptyState();
    state.highWaterSeq = "7";
    const saved = store.save(state);
    state.highWaterSeq = "8"; // changed after the call, before the write
    await saved;
    assert.equal(JSON.parse(await readFile(store.file, "utf8")).highWaterSeq, "7");
  });

  it("starts empty when there's no file yet", async () => {
    assert.deepEqual(await new FileStore(path.join(directory, "missing.json")).load(), emptyState());
  });
});
