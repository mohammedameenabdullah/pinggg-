import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { bytesEqual, FrameType, Kind, ProtocolError_Code, ReceiptType, uuidv7, type DecodedFrame } from "@network-chat/protocol";
import { DEFAULT_LIMITS } from "../config.js";
import type { TestConnection } from "../test-support/device.js";
import { TestDevice } from "../test-support/device.js";
import { Harness, needsDatabase } from "../test-support/harness.js";

type Deliver = Extract<DecodedFrame, { type: typeof FrameType.DELIVER }>;

const textOf = (deliver: Deliver) => {
  const body = deliver.message.envelope!.body;
  assert.equal(body.case, "ciphertext");
  return new TextDecoder().decode(body.value as Uint8Array);
};

let names = 0;
const fresh = (h: Harness, name: string) => TestDevice.register(h, `${name}${++names}`);

async function ackAll(connection: TestConnection, deliveries: Deliver[]) {
  connection.send(FrameType.DELIVER_ACK, { upToSeq: deliveries.at(-1)!.message.seq });
}

async function eventually(check: () => Promise<boolean>, what: string, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("sending and delivery (SPEC.md §5)", { skip: needsDatabase }, () => {
  let h: Harness;
  before(async () => (h = await Harness.start({ deliveryWindow: 4 })));
  after(() => h.stop());

  it("delivers a live message, then deletes it once the device acknowledges it", async () => {
    const [alice, bob] = [await fresh(h, "alice"), await fresh(h, "bob")];
    await alice.connect();
    const b = await bob.connect();
    await b.next(FrameType.CAUGHT_UP);

    const msgId = uuidv7();
    const ack = await alice.sendText(alice.conversationWith(bob), [bob], "hello bob", msgId);
    assert.equal(ack.type, FrameType.SEND_ACK);
    if (ack.type === FrameType.SEND_ACK) assert.equal(ack.message.convSeq, 1n);

    const deliver = await b.next(FrameType.DELIVER);
    const envelope = deliver.message.envelope!;
    assert.equal(textOf(deliver), "hello bob");
    assert.equal(envelope.senderAccount, alice.accountId);
    assert.equal(envelope.senderDevice, 1);
    assert.equal(envelope.kind, Kind.MESSAGE);
    assert.equal(envelope.convSeq, 1n);
    assert.ok(bytesEqual(envelope.msgId, msgId));
    assert.equal(await h.inboxCount(bob), 1, "kept until acknowledged");

    await ackAll(b, [deliver]);
    await eventually(async () => (await h.inboxCount(bob)) === 0, "the inbox is empty");
  });

  it("starts many conversations at once without running out of database connections", async () => {
    // More first messages in flight than the pool has connections (10): each SEND's transaction
    // must do all its work on its own connection, or they wait on each other until the pool times out.
    const senders = await Promise.all(Array.from({ length: 24 }, (_, i) => fresh(h, `burst${i}_`)));
    const peers = await Promise.all(Array.from({ length: 24 }, (_, i) => fresh(h, `burstpeer${i}_`)));
    await Promise.all(senders.map((sender) => sender.connect()));
    const started = Date.now();
    const replies = await Promise.all(senders.map((sender, i) => sender.sendText(sender.conversationWith(peers[i]), [peers[i]], "first")));
    assert.deepEqual(new Set(replies.map((reply) => reply.type)), new Set([FrameType.SEND_ACK]));
    assert.ok(Date.now() - started < 2_000, `took ${Date.now() - started} ms`);
    for (const sender of senders) sender.connection!.close();
  });

  it("queues messages for an offline device and delivers the backlog in order, then CAUGHT_UP", async () => {
    const [alice, bob] = [await fresh(h, "alice"), await fresh(h, "bob")];
    await alice.connect();
    for (const text of ["one", "two", "three"]) await alice.sendText(alice.conversationWith(bob), [bob], text);

    const b = await bob.connect();
    assert.equal(bob.authOk!.message.inboxBacklog, 3n);
    const deliveries = [await b.next(FrameType.DELIVER), await b.next(FrameType.DELIVER), await b.next(FrameType.DELIVER)];
    assert.deepEqual(deliveries.map(textOf), ["one", "two", "three"]);
    assert.deepEqual(deliveries.map((d) => d.message.seq), [1n, 2n, 3n]);
    assert.deepEqual(deliveries.map((d) => d.message.envelope!.convSeq), [1n, 2n, 3n]);
    await b.next(FrameType.CAUGHT_UP);
    await ackAll(b, deliveries);
  });

  it("accepts a retried SEND once: same SEND_ACK, one delivery", async () => {
    const [alice, bob] = [await fresh(h, "alice"), await fresh(h, "bob")];
    await alice.connect();
    const b = await bob.connect();
    const msgId = uuidv7();
    const first = await alice.sendText(alice.conversationWith(bob), [bob], "only once", msgId);
    const retry = await alice.sendText(alice.conversationWith(bob), [bob], "only once", msgId);
    assert.equal(first.type, FrameType.SEND_ACK);
    assert.equal(retry.type, FrameType.SEND_ACK);
    if (first.type === FrameType.SEND_ACK && retry.type === FrameType.SEND_ACK) {
      assert.equal(retry.message.convSeq, first.message.convSeq);
      assert.equal(retry.message.serverTimeMs, first.message.serverTimeMs);
    }
    const deliver = await b.next(FrameType.DELIVER);
    await b.expectNone(FrameType.DELIVER, 300);
    await ackAll(b, [deliver]);
  });

  it("hints the recipients again on a retried SEND, in case the first hint was lost", async () => {
    // As when a router crashes between committing a SEND and hinting the recipients' gateways:
    // the sender's retry lands on another router, which finds it already accepted.
    const [alice, bob] = [await fresh(h, "alice"), await fresh(h, "bob")];
    await alice.connect();
    const b = await bob.connect();
    await b.next(FrameType.CAUGHT_UP);
    const bus = (h.server.router as unknown as { bus: { notify: (addresses: unknown[]) => void } }).bus;
    const notify = bus.notify;
    bus.notify = () => (bus.notify = notify); // lose one hint
    const msgId = uuidv7();
    assert.equal((await alice.sendText(alice.conversationWith(bob), [bob], "hint lost", msgId)).type, FrameType.SEND_ACK);
    await b.expectNone(FrameType.DELIVER, 300);
    assert.equal((await alice.sendText(alice.conversationWith(bob), [bob], "hint lost", msgId)).type, FrameType.SEND_ACK);
    const deliver = await b.next(FrameType.DELIVER, 2_000);
    assert.equal(textOf(deliver), "hint lost");
    await ackAll(b, [deliver]);
  });

  it("redelivers an entry whose ack never arrived, after the device reconnects", async () => {
    const [alice, bob] = [await fresh(h, "alice"), await fresh(h, "bob")];
    await alice.connect();
    let b = await bob.connect();
    await alice.sendText(alice.conversationWith(bob), [bob], "ack me");
    const first = await b.next(FrameType.DELIVER);
    b.close(); // gone before acknowledging
    await b.closed;

    b = await bob.connect();
    const again = await b.next(FrameType.DELIVER);
    assert.equal(again.message.seq, first.message.seq);
    assert.ok(bytesEqual(again.message.envelope!.msgId, first.message.envelope!.msgId));
    await ackAll(b, [again]);
  });

  it("keeps at most delivery_window frames unacknowledged", async () => {
    const [alice, bob] = [await fresh(h, "alice"), await fresh(h, "bob")];
    await alice.connect();
    const b = await bob.connect();
    await b.next(FrameType.CAUGHT_UP);
    for (let i = 1; i <= 10; i++) await alice.sendText(alice.conversationWith(bob), [bob], `m${i}`);

    const window: Deliver[] = [];
    for (let i = 0; i < 4; i++) window.push(await b.next(FrameType.DELIVER));
    await b.expectNone(FrameType.DELIVER, 300); // window of 4 is full
    b.send(FrameType.DELIVER_ACK, { upToSeq: window[1].message.seq }); // ack two: two more may come
    const more = [await b.next(FrameType.DELIVER), await b.next(FrameType.DELIVER)];
    await b.expectNone(FrameType.DELIVER, 300);
    assert.deepEqual(more.map(textOf), ["m5", "m6"]);

    const rest: Deliver[] = [];
    let last = more[1];
    while (rest.length < 4) {
      b.send(FrameType.DELIVER_ACK, { upToSeq: last.message.seq });
      last = await b.next(FrameType.DELIVER);
      rest.push(last);
    }
    assert.deepEqual(rest.map(textOf), ["m7", "m8", "m9", "m10"]);
    await ackAll(b, rest);
  });

  it("reports missing and extra devices, then accepts the retry with the right list", async () => {
    const [alice, bob] = [await fresh(h, "alice"), await fresh(h, "bob")];
    const bob2 = await bob.addDevice();
    await alice.connect();
    const msgId = uuidv7();
    const conversation = alice.conversationWith(bob);

    const rejected = await alice.sendText(conversation, [bob, { accountId: bob.accountId, deviceId: 9 }], "hi", msgId);
    assert.equal(rejected.type, FrameType.ERROR);
    if (rejected.type !== FrameType.ERROR) return;
    assert.equal(rejected.message.code, ProtocolError_Code.MISMATCHED_DEVICES);
    assert.equal(rejected.message.details.case, "mismatchedDevices");
    if (rejected.message.details.case !== "mismatchedDevices") return;
    assert.deepEqual(rejected.message.details.value.missing.map((d) => [d.accountId, d.deviceId]), [[bob.accountId, bob2.deviceId]]);
    assert.deepEqual(rejected.message.details.value.extra.map((d) => [d.accountId, d.deviceId]), [[bob.accountId, 9]]);

    const accepted = await alice.sendText(conversation, [bob, bob2], "hi", msgId);
    assert.equal(accepted.type, FrameType.SEND_ACK);
    assert.equal(await h.inboxCount(bob), 1);
    assert.equal(await h.inboxCount(bob2), 1);
  });

  it("copies a message to the sender's own other devices", async () => {
    const [alice, bob] = [await fresh(h, "alice"), await fresh(h, "bob")];
    const alice2 = await alice.addDevice();
    await alice.connect();
    const a2 = await alice2.connect();
    assert.equal((await alice.sendText(alice.conversationWith(bob), [bob], "missing my own device")).type, FrameType.ERROR);
    await alice.sendText(alice.conversationWith(bob), [bob, alice2], "synced");
    const copy = await a2.next(FrameType.DELIVER);
    assert.equal(textOf(copy), "synced");
    assert.equal(copy.message.envelope!.senderDevice, 1);
  });

  it("forbids sending into a conversation the sender isn't part of", async () => {
    const [alice, bob, carol] = [await fresh(h, "alice"), await fresh(h, "bob"), await fresh(h, "carol")];
    await alice.connect();
    await alice.sendText(alice.conversationWith(bob), [bob], "just us");
    await carol.connect();
    const reply = await carol.sendText(alice.conversationWith(bob), [alice, bob], "let me in");
    assert.equal(reply.type === FrameType.ERROR && reply.message.code, ProtocolError_Code.FORBIDDEN);
  });

  it("rejects a conversation id that isn't the direct conversation of the two accounts", async () => {
    const [alice, bob] = [await fresh(h, "alice"), await fresh(h, "bob")];
    await alice.connect();
    const reply = await alice.sendText(randomBytes(16), [bob], "where am I");
    assert.equal(reply.type === FrameType.ERROR && reply.message.code, ProtocolError_Code.BAD_REQUEST);
  });

  it("routes receipts to every device of the sender, and READ to the reader's other devices", async () => {
    const [alice, bob] = [await fresh(h, "alice"), await fresh(h, "bob")];
    const [alice2, bob2] = [await alice.addDevice(), await bob.addDevice()];
    const a1 = await alice.connect();
    const a2 = await alice2.connect();
    const b1 = await bob.connect();
    const b2 = await bob2.connect();
    const conversation = alice.conversationWith(bob);
    const msgId = uuidv7();
    await alice.sendText(conversation, [bob, bob2, alice2], "did you get this?", msgId);
    await ackAll(a2, [await a2.next(FrameType.DELIVER)]);
    await ackAll(b2, [await b2.next(FrameType.DELIVER)]);
    await ackAll(b1, [await b1.next(FrameType.DELIVER)]);

    const refs = [{ senderAccount: alice.accountId, msgId }];
    assert.equal((await b1.request(FrameType.RECEIPT, { conversationId: conversation, type: ReceiptType.DELIVERED, refs })).type, FrameType.OK);
    for (const connection of [a1, a2]) {
      const receipt = await connection.next(FrameType.DELIVER);
      const envelope = receipt.message.envelope!;
      assert.equal(envelope.kind, Kind.RECEIPT);
      assert.equal(envelope.body.case, "receipt");
      if (envelope.body.case !== "receipt") return;
      assert.equal(envelope.body.value.type, ReceiptType.DELIVERED);
      assert.equal(envelope.body.value.readerAccount, bob.accountId);
      assert.equal(envelope.body.value.readerDevice, 1);
      assert.ok(bytesEqual(envelope.body.value.msgIds[0], msgId));
      await ackAll(connection, [receipt]);
    }
    await b2.expectNone(FrameType.DELIVER, 200); // DELIVERED is only for the sender

    await b1.request(FrameType.RECEIPT, { conversationId: conversation, type: ReceiptType.READ, refs });
    for (const connection of [a1, a2, b2]) {
      const read = await connection.next(FrameType.DELIVER);
      assert.equal(read.message.envelope!.body.case === "receipt" && read.message.envelope!.body.value.type, ReceiptType.READ);
    }
  });

  it("delivers over WebSocket exactly as over TLS", async () => {
    const [alice, bob] = [await fresh(h, "alice"), await fresh(h, "bob")];
    await alice.connect();
    const b = await bob.connect({ transport: "websocket" });
    await alice.sendText(alice.conversationWith(bob), [bob], "via websocket");
    const deliver = await b.next(FrameType.DELIVER);
    assert.equal(textOf(deliver), "via websocket");
    await ackAll(b, [deliver]);
    await eventually(async () => (await h.inboxCount(bob)) === 0, "the inbox is empty");
  });
});

describe("slow consumers (SPEC.md §5.3)", { skip: needsDatabase }, () => {
  /** The largest message the relay accepts: a full window of these is more than the outbound cap. */
  const largest = "x".repeat(DEFAULT_LIMITS.maxCiphertextBytes);

  for (const transport of ["tcp", "websocket"] as const) {
    it(`delivers a backlog of the largest messages on one connection (${transport})`, async () => {
      const h = await Harness.start(); // the real limits
      try {
        const [alice, bob] = [await fresh(h, "alice"), await fresh(h, "bob")];
        await alice.connect();
        const total = DEFAULT_LIMITS.deliveryWindow + 16;
        for (let i = 0; i < total; i++) await alice.sendText(alice.conversationWith(bob), [bob], largest);

        const b = await bob.connect({ transport });
        for (let i = 0; i < total; i++) await ackAll(b, [await b.next(FrameType.DELIVER)]);
        await b.next(FrameType.CAUGHT_UP);
        await eventually(async () => (await h.inboxCount(bob)) === 0, "the inbox is empty");
        assert.equal(h.logs.some((line) => line.includes("slow consumer")), false, "a burst isn't a slow consumer");
      } finally {
        await h.stop();
      }
    });
  }

  it("sends at the pace of a device that reads slowly, instead of dropping it", async () => {
    const h = await Harness.start({ slowConsumerMs: 1_000 });
    try {
      const [alice, bob] = [await fresh(h, "alice"), await fresh(h, "bob")];
      await alice.connect();
      const total = 100;
      for (let i = 0; i < total; i++) await alice.sendText(alice.conversationWith(bob), [bob], largest);

      const b = await bob.connect();
      const startedAt = Date.now();
      for (let i = 0; i < total; i++) {
        await ackAll(b, [await b.next(FrameType.DELIVER)]);
        b.pause();
        await new Promise((resolve) => setTimeout(resolve, 25));
        b.resume();
      }
      assert.ok(Date.now() - startedAt > 2_000, "it took far longer than a stuck device is given");
      await eventually(async () => (await h.inboxCount(bob)) === 0, "the inbox is empty");
    } finally {
      await h.stop();
    }
  });

  it("drops a device that stops reading, without delaying the other devices", async () => {
    const h = await Harness.start({ deliveryWindow: 512, slowConsumerMs: 3_000 });
    try {
      const [alice, bob] = [await TestDevice.register(h, "alice"), await TestDevice.register(h, "bob")];
      const bob2 = await bob.addDevice();
      await alice.connect();
      const stalled = await bob.connect();
      const healthy = await bob2.connect();
      stalled.pause(); // bob's first device stops reading its socket

      const payload = "x".repeat(60_000);
      const total = 300; // ≈ 18 MB per device: more than the kernel buffers can absorb
      let received = 0;
      const receiving = (async () => {
        while (received < total) {
          const deliver = await healthy.next(FrameType.DELIVER, 10_000);
          received++;
          healthy.send(FrameType.DELIVER_ACK, { upToSeq: deliver.message.seq });
        }
      })();
      for (let i = 0; i < total; i++) await alice.sendText(alice.conversationWith(bob), [bob, bob2], payload);
      await receiving;
      assert.equal(received, total, "the healthy device got everything while the other was stalled");

      await eventually(async () => h.logs.some((line) => line.includes(`${bob.accountId}/1`) && line.includes("slow consumer")), "the stalled device is dropped", 10_000);
      stalled.resume();
      await stalled.closed;
      assert.ok((await h.inboxCount(bob)) > 0, "its entries wait in the inbox for its next connection");
    } finally {
      await h.stop();
    }
  });
});
