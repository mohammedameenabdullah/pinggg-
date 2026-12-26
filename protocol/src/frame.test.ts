import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_MAX_FRAME_BYTES, encodeFrame, FrameDecoder, FrameError, HEADER_BYTES, type Frame } from "./frame.js";
import { concatBytes } from "./ids.js";

/** Small deterministic PRNG (mulberry32) so failures reproduce. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

function payload(size: number, fill: number): Uint8Array {
  return new Uint8Array(size).map((_, i) => (fill + i) & 0xff);
}

const sample: Frame[] = [
  { type: 0x10, flags: 0, id: 1, payload: payload(37, 7) },
  { type: 0x7e, flags: 0, id: 0xffffffff, payload: new Uint8Array(0) }, // empty payload, largest id
  { type: 0x12, flags: 0, id: 0, payload: payload(1500, 99) }, // larger than a typical TCP segment
];

const stream = concatBytes(...sample.map((frame) => encodeFrame(frame.type, frame.id, frame.payload)));

function assertFrames(actual: Frame[], expected: Frame[]) {
  assert.equal(actual.length, expected.length, "frame count");
  actual.forEach((frame, i) => {
    assert.equal(frame.type, expected[i].type, `frame ${i} type`);
    assert.equal(frame.id, expected[i].id, `frame ${i} id`);
    assert.equal(frame.flags, 0, `frame ${i} flags`);
    assert.deepEqual(frame.payload, expected[i].payload, `frame ${i} payload`);
  });
}

describe("encodeFrame", () => {
  it("writes the big-endian header described in SPEC.md §2", () => {
    const frame = encodeFrame(0x10, 0x01020304, Uint8Array.of(0xaa, 0xbb));
    assert.deepEqual(frame, Uint8Array.of(0, 0, 0, 8, 0x10, 0, 1, 2, 3, 4, 0xaa, 0xbb));
  });

  it("rejects out-of-range header fields", () => {
    assert.throws(() => encodeFrame(256, 0), RangeError);
    assert.throws(() => encodeFrame(1, -1), RangeError);
    assert.throws(() => encodeFrame(1, 2 ** 32), RangeError);
    assert.throws(() => encodeFrame(1, 0, undefined, 256), RangeError);
  });
});

describe("FrameDecoder", () => {
  it("returns both frames when two arrive in one read", () => {
    const two = concatBytes(encodeFrame(0x10, 1, payload(5, 1)), encodeFrame(0x10, 2, payload(5, 2)));
    const frames = new FrameDecoder().push(two);
    assert.deepEqual(frames.map((frame) => frame.id), [1, 2]);
  });

  it("reassembles a stream split at every possible point", () => {
    for (let split = 0; split <= stream.length; split++) {
      const decoder = new FrameDecoder();
      const frames = [...decoder.push(stream.subarray(0, split)), ...decoder.push(stream.subarray(split))];
      assertFrames(frames, sample);
      assert.equal(decoder.buffered, 0);
    }
  });

  it("reassembles a stream delivered one byte at a time", () => {
    const decoder = new FrameDecoder();
    const frames: Frame[] = [];
    for (const byte of stream) frames.push(...decoder.push(Uint8Array.of(byte)));
    assertFrames(frames, sample);
  });

  it("returns thousands of frames coalesced into a single read, in order", () => {
    const many = Array.from({ length: 5000 }, (_, i): Frame => ({ type: 0x12, flags: 0, id: i, payload: payload(i % 64, i) }));
    const frames = new FrameDecoder().push(concatBytes(...many.map((frame) => encodeFrame(frame.type, frame.id, frame.payload))));
    assertFrames(frames, many);
  });

  it("survives random chunking of random frames (500 seeded trials)", () => {
    for (let seed = 1; seed <= 500; seed++) {
      const next = random(seed);
      const frames = Array.from({ length: 1 + Math.floor(next() * 20) }, (_, i): Frame => ({
        type: 1 + Math.floor(next() * 0x7f),
        flags: 0,
        id: Math.floor(next() * 2 ** 32),
        payload: payload(Math.floor(next() ** 3 * 4000), i),
      }));
      const bytes = concatBytes(...frames.map((frame) => encodeFrame(frame.type, frame.id, frame.payload)));
      const decoder = new FrameDecoder();
      const decoded: Frame[] = [];
      for (let offset = 0; offset < bytes.length; ) {
        const size = 1 + Math.floor(next() * 3000);
        decoded.push(...decoder.push(bytes.subarray(offset, offset + size)));
        offset += size;
      }
      assertFrames(decoded, frames);
      assert.equal(decoder.buffered, 0, `seed ${seed}: leftover bytes`);
    }
  });

  it("rejects an oversized frame as soon as its 4 length bytes arrive, before buffering the payload", () => {
    const decoder = new FrameDecoder(1024);
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, 1024); // 4 + 1024 bytes > 1024
    assert.throws(() => decoder.push(header), (error: FrameError) => error.code === "FRAME_TOO_LARGE");
    assert.equal(decoder.buffered, 4);
  });

  it("accepts a frame of exactly the maximum size", () => {
    const frame = encodeFrame(0x10, 9, payload(DEFAULT_MAX_FRAME_BYTES - HEADER_BYTES, 3));
    assert.equal(frame.length, DEFAULT_MAX_FRAME_BYTES);
    assert.equal(new FrameDecoder().push(frame).length, 1);
  });

  it("rejects a length shorter than the header", () => {
    assert.throws(() => new FrameDecoder().push(Uint8Array.of(0, 0, 0, 5, 1, 0, 0, 0, 0)), (error: FrameError) => error.code === "BAD_FRAME");
  });

  it("rejects unknown flags", () => {
    const frame = encodeFrame(0x10, 1, payload(3, 0), 0x01);
    assert.throws(() => new FrameDecoder().push(frame), (error: FrameError) => error.code === "BAD_FRAME" && /flags/.test(error.message));
  });

  it("stays failed after a framing error, so a desynchronised stream can't be trusted", () => {
    const decoder = new FrameDecoder();
    assert.throws(() => decoder.push(Uint8Array.of(0, 0, 0, 1)), FrameError);
    assert.throws(() => decoder.push(encodeFrame(0x10, 1)), FrameError);
  });

  it("does not alias its internal buffer in returned payloads", () => {
    const decoder = new FrameDecoder();
    const [first] = decoder.push(encodeFrame(0x10, 1, payload(10, 1)));
    const snapshot = Uint8Array.from(first.payload);
    decoder.push(encodeFrame(0x10, 2, payload(10, 200)));
    assert.deepEqual(first.payload, snapshot);
  });
});
