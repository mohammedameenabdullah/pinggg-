/**
 * Encryption for media blobs (SPEC.md §5.9).
 *
 * A file can be far bigger than a message, so it's encrypted in 64 KiB
 * segments, each sealed on its own with AES-256-GCM: the STREAM construction
 * (Hoang, Reyhanitabar, Rogaway and Vizár, 2015), as used by age and Tink.
 *
 *   key       = HKDF-SHA256(media_key, salt = 32 zero bytes, info = "ncp/2 media", 32 bytes)
 *   nonce(i)  = i as 11 bytes, big-endian || 0x01 for the last segment, 0x00 otherwise
 *   blob      = AES-256-GCM(key, nonce(0), segment 0) || … || AES-256-GCM(key, nonce(n-1), segment n-1)
 *
 * - The counter in the nonce stops segments from being reordered or repeated,
 *   and the last-segment flag stops the blob from being cut short: a blob that
 *   ends on a segment not marked last fails to decrypt.
 * - Each segment can be checked and decrypted alone, so memory use is one
 *   segment and a download can be decrypted as it arrives.
 * - The plaintext is first padded with zeros to a Padmé length (Nikitin et
 *   al., "Reducing Metadata Leakage from Encrypted Files and Communication
 *   with PURBs", 2019): at most 12% larger, and the blob's size reveals only
 *   O(log log n) bits of the file's. The real size travels in the Attachment,
 *   inside the end-to-end encrypted message.
 * - media_key is fresh random bytes for every file, so no (key, nonce) pair is
 *   ever used twice.
 */
import { gcm } from "@noble/ciphers/aes.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hkdfSha256, random, type Bytes } from "./primitives.js";

export const SEGMENT_BYTES = 65_536;
export const TAG_BYTES = 16;
const BATCH_BYTES = 1024 * 1024;

/** Where the bytes of a file come from: a buffer, a file on disk, a browser File. */
export interface BlobSource {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

export const bytesSource = (bytes: Uint8Array): BlobSource => ({ size: bytes.length, read: async (offset, length) => bytes.subarray(offset, offset + length) });

/** Padmé: rounds a length up so that only its top bits (about log2 log2 n of them) stay significant. */
export function padme(length: number): number {
  if (length < 2) return length;
  const exponent = Math.floor(Math.log2(length));
  const sizeBits = Math.floor(Math.log2(exponent)) + 1;
  const step = 2 ** (exponent - sizeBits);
  return Math.ceil(length / step) * step;
}

/** How a file of `size` bytes is laid out as a blob. */
export function mediaLayout(size: number): { paddedSize: number; segments: number; ciphertextSize: number } {
  const paddedSize = padme(size);
  const segments = Math.max(1, Math.ceil(paddedSize / SEGMENT_BYTES));
  return { paddedSize, segments, ciphertextSize: paddedSize + segments * TAG_BYTES };
}

export const segmentKey = (mediaKey: Bytes): Bytes => hkdfSha256(mediaKey, new Uint8Array(32), "ncp/2 media", 32);

function nonce(index: number, last: boolean): Bytes {
  const out = new Uint8Array(12);
  new DataView(out.buffer).setBigUint64(3, BigInt(index)); // bytes 0-10: the index (its top 3 bytes stay zero)
  out[11] = last ? 1 : 0;
  return out;
}

export const encryptSegment = (key: Bytes, index: number, last: boolean, plaintext: Bytes): Bytes => gcm(key, nonce(index, last)).encrypt(plaintext);

/** Throws if the segment was altered, moved, or isn't the one expected at this position. */
export const decryptSegment = (key: Bytes, index: number, last: boolean, ciphertext: Bytes): Bytes => gcm(key, nonce(index, last)).decrypt(ciphertext);

export interface EncryptedBlob {
  /** The 32-byte media key: goes in the Attachment, nowhere else. */
  key: Bytes;
  /** SHA-256 of the whole blob. */
  digest: Bytes;
  /** The file's real size. */
  size: number;
  ciphertextSize: number;
}

/**
 * Encrypts a file under a new random key, handing the blob to `write` in
 * batches of about 1 MiB, in order.
 */
export async function encryptBlob(source: BlobSource, write: (chunk: Bytes) => Promise<void>): Promise<EncryptedBlob> {
  const key = random(32);
  const aesKey = segmentKey(key);
  const { paddedSize, segments, ciphertextSize } = mediaLayout(source.size);
  const hash = sha256.create();
  let batch: Bytes[] = [];
  let batched = 0;
  for (let index = 0; index < segments; index++) {
    const start = index * SEGMENT_BYTES;
    const plaintext = new Uint8Array(Math.min(SEGMENT_BYTES, paddedSize - start)); // zeros past the file's end: the padding
    if (start < source.size) plaintext.set(await source.read(start, Math.min(plaintext.length, source.size - start)));
    const sealed = encryptSegment(aesKey, index, index === segments - 1, plaintext);
    hash.update(sealed);
    batch.push(sealed);
    batched += sealed.length;
    if (batched >= BATCH_BYTES || index === segments - 1) {
      await write(concatAll(batch, batched));
      batch = [];
      batched = 0;
    }
  }
  return { key, digest: hash.digest(), size: source.size, ciphertextSize };
}

/**
 * Decrypts a blob segment by segment, handing the file's bytes to `write` in
 * order, without the padding. Throws, having written only verified bytes, if
 * any segment fails.
 */
export async function decryptBlob(read: (offset: number, length: number) => Promise<Uint8Array>, key: Bytes, size: number, write: (chunk: Bytes) => Promise<void>): Promise<void> {
  const aesKey = segmentKey(key);
  const { paddedSize, segments } = mediaLayout(size);
  let written = 0;
  for (let index = 0; index < segments; index++) {
    const plainLength = Math.min(SEGMENT_BYTES, paddedSize - index * SEGMENT_BYTES);
    const sealed = await read(index * (SEGMENT_BYTES + TAG_BYTES), plainLength + TAG_BYTES);
    if (sealed.length !== plainLength + TAG_BYTES) throw new Error("the blob is shorter than its attachment says");
    const plaintext = decryptSegment(aesKey, index, index === segments - 1, sealed);
    const keep = Math.min(plaintext.length, size - written);
    if (keep > 0) await write(plaintext.subarray(0, keep));
    written += Math.max(keep, 0);
  }
}

/** SHA-256 of a whole blob, read in pieces. */
export async function digestOf(read: (offset: number, length: number) => Promise<Uint8Array>, length: number): Promise<Bytes> {
  const hash = sha256.create();
  for (let offset = 0; offset < length; offset += BATCH_BYTES) hash.update(await read(offset, Math.min(BATCH_BYTES, length - offset)));
  return hash.digest();
}

function concatAll(parts: Bytes[], total: number): Bytes {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
