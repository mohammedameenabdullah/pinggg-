import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { bytesSource, decryptBlob, encryptBlob, mediaLayout, padme, SEGMENT_BYTES, TAG_BYTES } from "./media.js";

const SEALED = SEGMENT_BYTES + TAG_BYTES;

async function encrypt(file: Uint8Array) {
  const parts: Uint8Array[] = [];
  const result = await encryptBlob(bytesSource(file), async (chunk) => void parts.push(chunk.slice()));
  return { ...result, blob: Buffer.concat(parts) };
}

async function decrypt(blob: Uint8Array, key: Uint8Array, size: number): Promise<Buffer> {
  const out: Uint8Array[] = [];
  await decryptBlob(async (offset, length) => blob.subarray(offset, offset + length), key, size, async (chunk) => void out.push(chunk.slice()));
  return Buffer.concat(out);
}

describe("media encryption (SPEC.md §5.9)", () => {
  it("pads with Padmé: never more than 12% extra, and few distinct sizes", () => {
    let previous = 0;
    for (let length = 0; length <= 200_000; length++) {
      const padded = padme(length);
      assert.ok(padded >= length && padded >= previous, `padme(${length}) = ${padded}`);
      if (length >= 2) assert.ok(padded <= length * 1.12, `padme(${length}) = ${padded} is more than 12% bigger`);
      previous = padded;
    }
    // Every file between 512 KiB and 1 MiB looks like one of 32 sizes.
    const sizes = new Set<number>();
    for (let length = 2 ** 19; length < 2 ** 20; length += 97) sizes.add(padme(length));
    assert.ok(sizes.size <= 33, `${sizes.size} distinct sizes`);
  });

  it("round-trips files of every awkward size, and the digest is the blob's SHA-256", async () => {
    for (const size of [0, 1, 159, SEGMENT_BYTES - 1, SEGMENT_BYTES, SEGMENT_BYTES + 1, 3 * SEGMENT_BYTES + 5, 300_000]) {
      const file = randomBytes(size);
      const { key, digest, blob, ciphertextSize } = await encrypt(file);
      assert.equal(blob.length, ciphertextSize, `size ${size}`);
      assert.equal(ciphertextSize, mediaLayout(size).ciphertextSize);
      assert.ok(Buffer.from(digest).equals(createHash("sha256").update(blob).digest()));
      assert.ok((await decrypt(blob, key, size)).equals(file), `size ${size}`);
    }
  });

  it("uses a new key every time, so the same file never gives the same blob", async () => {
    const file = randomBytes(1_000);
    const [a, b] = [await encrypt(file), await encrypt(file)];
    assert.notDeepEqual(a.key, b.key);
    assert.ok(!a.blob.equals(b.blob));
  });

  it("rejects a blob that was altered, reordered, cut short, or opened with the wrong key", async () => {
    const size = 3 * SEGMENT_BYTES; // three segments
    const file = randomBytes(size);
    const { key, blob } = await encrypt(file);
    assert.equal(blob.length, 3 * SEALED);

    const flipped = Buffer.from(blob);
    flipped[SEALED + 100] ^= 1;
    await assert.rejects(decrypt(flipped, key, size), Error, "one changed bit");

    const swapped = Buffer.concat([blob.subarray(SEALED, 2 * SEALED), blob.subarray(0, SEALED), blob.subarray(2 * SEALED)]);
    await assert.rejects(decrypt(swapped, key, size), Error, "segments swapped");

    await assert.rejects(decrypt(blob.subarray(0, 2 * SEALED), key, size), /shorter/, "last segment missing");
    // Even passed off as a complete two-segment file, the second segment isn't marked last.
    await assert.rejects(decrypt(blob.subarray(0, 2 * SEALED), key, 2 * SEGMENT_BYTES), Error, "truncated at a segment boundary");

    await assert.rejects(decrypt(blob, randomBytes(32), size), Error, "wrong key");
    assert.ok((await decrypt(blob, key, size)).equals(file));
  });

  it("writes only verified bytes before failing", async () => {
    const file = randomBytes(2 * SEGMENT_BYTES);
    const { key, blob } = await encrypt(file);
    const broken = Buffer.from(blob);
    broken[SEALED + 5] ^= 1; // the second segment
    const written: Uint8Array[] = [];
    await assert.rejects(decryptBlob(async (offset, length) => broken.subarray(offset, offset + length), key, file.length, async (chunk) => void written.push(chunk.slice())));
    assert.ok(Buffer.concat(written).equals(file.subarray(0, SEGMENT_BYTES)), "only the first, intact segment");
  });
});
