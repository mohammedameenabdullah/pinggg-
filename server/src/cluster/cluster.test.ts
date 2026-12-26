/**
 * A cluster in one process: two gateways and two routers, each a full
 * NcpServer with its own key-value connection, sharing one respd (the RESP
 * server in kv/) and one PostgreSQL database. Clients connect to different
 * gateways, so everything here crosses the internal link and the pub/sub bus.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { RespClient, RespServer } from "@network-chat/kv";
import { Bye_Reason, FrameType } from "@network-chat/protocol";
import { TestDevice, type TestConnection } from "../test-support/device.js";
import { Harness, needsDatabase, type NodeOptions } from "../test-support/harness.js";

const GRACE_MS = 300;
const LEASE_MS = 2_500; // longer than the store client's longest wait to reconnect (2 s)
let names = 0;

const until = async (condition: () => boolean | Promise<boolean>, what: string, timeoutMs = 5_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

/** Receives `count` messages as a client does, acknowledging them: unacknowledged, the delivery window (64) would stop them. */
async function receiveAll(connection: TestConnection, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    const deliver = await connection.next(FrameType.DELIVER);
    connection.send(FrameType.DELIVER_ACK, { upToSeq: deliver.message.seq });
  }
}

describe("cluster: gateways and routers (SPEC.md §14)", { skip: needsDatabase }, () => {
  let kvServer: RespServer;
  let kvPort = 0;
  let mediaDir = "";
  const nodes: Harness[] = [];
  let gwA: Harness;
  let gwB: Harness;
  let r1: Harness;
  let r2: Harness;

  async function node(serverId: string, roles: ("gateway" | "router")[], extra: NodeOptions = {}): Promise<Harness> {
    const harness = await Harness.start(
      { presenceGraceMs: GRACE_MS },
      {
        serverId,
        fresh: nodes.length === 0,
        media: { dir: mediaDir, tokenSecret: Buffer.alloc(32, 7) },
        ...extra,
        cluster: { roles, kvUrl: `redis://127.0.0.1:${kvPort}`, link: roles.includes("router") ? { host: "127.0.0.1", port: 0, advertise: null } : null, drainDelayMs: 0, leaseMs: LEASE_MS, ...extra.cluster },
      },
    );
    nodes.push(harness);
    return harness;
  }

  before(async () => {
    kvServer = new RespServer({ host: "127.0.0.1", port: 0 });
    kvPort = await kvServer.listen();
    mediaDir = await mkdtemp(path.join(tmpdir(), "ncp-cluster-media-"));
    r1 = await node("r1", ["router"]);
    r2 = await node("r2", ["router"]);
    gwA = await node("gw-a", ["gateway"]);
    gwB = await node("gw-b", ["gateway"]);
    await until(() => gwA.server.routerPool.routers.length === 2 && gwB.server.routerPool.routers.length === 2, "both gateways to link to both routers");
  });

  after(async () => {
    for (const harness of nodes.reverse()) await harness.stop().catch(() => {});
    await kvServer.close();
    await rm(mediaDir, { recursive: true, force: true });
  });

  /** Two accounts that share a direct conversation, connected to different gateways. */
  async function pair() {
    const alice = await TestDevice.register(gwA, `alice${++names}`);
    const bob = await TestDevice.register(gwA, `bob${names}`);
    const a = await alice.connect({ via: gwA });
    const b = await bob.connect({ via: gwB });
    assert.equal((await b.next(FrameType.CAUGHT_UP)).type, FrameType.CAUGHT_UP);
    return { alice, bob, a, b };
  }

  it("delivers between devices on different gateways, through the router that owns the sender", async () => {
    const { alice, bob, b } = await pair();
    const before = { r1: r1.server.routerService.handled, r2: r2.server.routerService.handled };
    const ack = await alice.sendText(alice.conversationWith(bob), [bob], "across the cluster");
    assert.equal(ack.type, FrameType.SEND_ACK);
    const deliver = await b.next(FrameType.DELIVER);
    assert.equal(deliver.message.envelope?.senderAccount, alice.accountId);

    const owner = gwA.server.routerPool.ownerOf(alice.accountId);
    const handled = { r1: r1.server.routerService.handled - before.r1, r2: r2.server.routerService.handled - before.r2 };
    assert.equal(owner === "r1" ? handled.r1 : handled.r2, 1, "the owner handled the SEND");
    assert.equal(owner === "r1" ? handled.r2 : handled.r1, 0, "the other router didn't");
    assert.equal(gwA.server.routerService.handled + gwB.server.routerService.handled, 0, "gateways forward, they don't route");
  });

  it("agrees on account ownership across gateways and spreads accounts over both routers", () => {
    const owners = new Map<string, number>();
    for (let account = 1n; account <= 2_000n; account++) {
      const owner = gwA.server.routerPool.ownerOf(account)!;
      assert.equal(gwB.server.routerPool.ownerOf(account), owner);
      owners.set(owner, (owners.get(owner) ?? 0) + 1);
    }
    assert.deepEqual([...owners.keys()].sort(), ["r1", "r2"]);
    for (const count of owners.values()) assert.ok(count > 700, `uneven split: ${[...owners.values()]}`);
  });

  it("carries typing notices and presence between gateways", async () => {
    const { alice, bob, a, b } = await pair();
    await alice.sendText(alice.conversationWith(bob), [bob], "hi");
    a.send(FrameType.TYPING, { conversationId: alice.conversationWith(bob), active: true });
    const notice = await b.next(FrameType.TYPING_NOTICE);
    assert.equal(notice.message.accountId, alice.accountId);

    assert.equal((await b.request(FrameType.PRESENCE_SUBSCRIBE, { accountIds: [alice.accountId] })).type, FrameType.OK);
    assert.equal((await b.next(FrameType.PRESENCE)).message.online, true, "alice is online on the other gateway");
    a.close();
    await a.closed;
    await b.expectNone(FrameType.PRESENCE, GRACE_MS / 2);
    assert.equal((await b.next(FrameType.PRESENCE, 3_000)).message.online, false);
    await alice.connect({ via: gwB });
    assert.equal((await b.next(FrameType.PRESENCE)).message.online, true);
  });

  it("doesn't flicker offline when a device moves to another gateway within the grace period", async () => {
    const { alice, bob, a, b } = await pair();
    await alice.sendText(alice.conversationWith(bob), [bob], "hi"); // presence is only for contacts
    await b.request(FrameType.PRESENCE_SUBSCRIBE, { accountIds: [alice.accountId] });
    assert.equal((await b.next(FrameType.PRESENCE)).message.online, true);
    a.close();
    await a.closed;
    await alice.connect({ via: gwB }); // back, elsewhere, within the grace period
    await b.expectNone(FrameType.PRESENCE, GRACE_MS * 2);
  });

  it("replaces a device's connection on another gateway", async () => {
    const { alice, a } = await pair();
    await alice.connect({ via: gwB });
    assert.equal((await a.next(FrameType.BYE)).message.reason, Bye_Reason.REPLACED);
  });

  it("keeps serving through a router deploy: GOAWAY, finish in flight, move to the other router", async () => {
    const { alice, bob, b } = await pair();
    const extra = await node("r3", ["router"]);
    await until(() => gwA.server.routerPool.routers.length === 3, "gw-a to link to r3");
    let sent = 0;
    const errors: number[] = [];
    let stop = false;
    const sending = (async () => {
      while (!stop) {
        const reply = await alice.sendText(alice.conversationWith(bob), [bob], `m${sent}`);
        if (reply.type === FrameType.SEND_ACK) sent++;
        else errors.push(reply.type);
      }
    })();
    await until(() => sent >= 20, "some sends before the deploy");
    await extra.stop(); // drains: GOAWAY, then leaves
    nodes.splice(nodes.indexOf(extra), 1);
    const atStop = sent;
    await until(() => sent >= atStop + 20, "sends after the deploy");
    stop = true;
    await sending;
    assert.deepEqual(errors, [], "no request failed");
    assert.deepEqual([...gwA.server.routerPool.routers].sort(), ["r1", "r2"]);
    await receiveAll(b, sent);
  });

  it("drains a gateway for a deploy: health turns 503, then clients are told to reconnect, spread out", async () => {
    const gwC = await node("gw-c", ["gateway"], { cluster: { drainDelayMs: 400 } });
    nodes.splice(nodes.indexOf(gwC), 1);
    const alice = await TestDevice.register(gwA, `drain${++names}`);
    const a = await alice.connect({ via: gwC });
    const stopping = gwC.stop();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const health = await fetch(`${gwC.baseUrl}/v2/health`);
    assert.equal(health.status, 503, "load balancers see it draining");
    assert.equal(((await health.json()) as { draining: boolean }).draining, true);
    assert.equal(a.isClosed, false, "connected clients keep working during the delay");
    const bye = await a.next(FrameType.BYE, 3_000);
    assert.equal(bye.message.reason, Bye_Reason.SERVER_SHUTDOWN);
    assert.ok(bye.message.retryAfterMs <= gwC.server.options.config.limits.drainWindowMs);
    await stopping;
    await alice.connect({ via: gwA }); // where the balancer sends it next
  });

  it("survives a router crash: requests in flight are retried on the next owner, without duplicates", async () => {
    const r3 = await node("r3", ["router"]);
    await until(() => gwA.server.routerPool.routers.length === 3, "gw-a to link to r3");
    // An account r3 owns, so the crash hits its requests.
    let alice: TestDevice | null = null;
    for (let i = 0; i < 40 && !alice; i++) {
      const candidate = await TestDevice.register(gwA, `crash${++names}`);
      if (gwA.server.routerPool.ownerOf(candidate.accountId) === "r3") alice = candidate;
    }
    assert.ok(alice, "found an account owned by r3");
    const bob = await TestDevice.register(gwA, `crashbob${names}`);
    await alice.connect({ via: gwA });
    const b = await bob.connect({ via: gwB });
    let sent = 0;
    const errors: number[] = [];
    let stop = false;
    const sending = (async () => {
      while (!stop) {
        const reply = await alice.sendText(alice.conversationWith(bob), [bob], `m${sent}`);
        if (reply.type === FrameType.SEND_ACK) sent++;
        else errors.push(reply.type);
      }
    })();
    await until(() => sent >= 20, "sends through r3");
    r3.server.linkServer!.abort(); // crash: links drop mid-request, no GOAWAY, no leave
    r3.server.membership.stop();
    const atCrash = sent;
    await until(() => sent >= atCrash + 20, "sends after the crash");
    stop = true;
    await sending;
    assert.deepEqual(errors, [], "SEND is safe to repeat, so the gateway retried instead of failing");
    assert.equal(gwA.server.routerPool.ownerOf(alice.accountId) === "r3", false, "r3 left the ring");
    await receiveAll(b, sent);
    await b.expectNone(FrameType.DELIVER, 300); // a SEND r3 applied before crashing was deduplicated by msg_id
    await until(() => !gwA.server.membership.nodes().some((n) => n.name === "r3"), "the crashed router's lease to expire");
    nodes.splice(nodes.indexOf(r3), 1);
    await r3.stop();
  });

  it("recovers from a key-value store restart: gateways re-register their sessions and resubscribe", async () => {
    const { alice, bob, b } = await pair();
    await kvServer.close(); // every registration and subscription is gone with it
    kvServer = new RespServer({ host: "127.0.0.1", port: kvPort });
    await kvServer.listen();
    const client = new RespClient(`redis://127.0.0.1:${kvPort}`);
    await client.connect();
    try {
      await until(() => kvServer.engine.keyCount > 0, "nodes to come back", 10_000);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const registered = (await client.command("HLEN", `ncp:reg:${bob.accountId}`)) as number;
      assert.equal(registered, 1, "bob's gateway registered him again");
    } finally {
      await client.close();
    }
    assert.equal((await alice.sendText(alice.conversationWith(bob), [bob], "after the outage")).type, FrameType.SEND_ACK);
    assert.equal((await b.next(FrameType.DELIVER, 5_000)).type, FrameType.DELIVER);
  });

  it("survives a store outage longer than a lease: no node takes another for dead, both gateways keep delivering", async () => {
    // Every lease is gone with the store, and nobody could renew one for longer than a lease lasts.
    // That's the store's outage, not the nodes': a janitor that believed otherwise would remove
    // the registrations gateways had just written again, and their devices would hear nothing more.
    const { alice, bob, a, b } = await pair();
    const logged = nodes.map((n) => n.logs.length);
    await kvServer.close();
    await new Promise((resolve) => setTimeout(resolve, LEASE_MS + 500));
    kvServer = new RespServer({ host: "127.0.0.1", port: kvPort });
    await kvServer.listen();
    const client = new RespClient(`redis://127.0.0.1:${kvPort}`);
    await client.connect();
    try {
      const registered = async (account: bigint) => (await client.command("HLEN", `ncp:reg:${account}`)) as number;
      const deadline = Date.now() + 10_000;
      while ((await registered(alice.accountId)) + (await registered(bob.accountId)) < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      await new Promise((resolve) => setTimeout(resolve, LEASE_MS + 1_000)); // time for any janitor to act
      assert.equal(await registered(alice.accountId), 1, "gw-a's registration of alice stands");
      assert.equal(await registered(bob.accountId), 1, "gw-b's registration of bob stands");
    } finally {
      await client.close();
    }
    const deaths = nodes.flatMap((n, i) => n.logs.slice(logged[i] ?? 0)).filter((line) => line.includes("is gone"));
    assert.deepEqual(deaths, [], "nobody was taken for dead");
    assert.equal((await alice.sendText(alice.conversationWith(bob), [bob], "to gw-b")).type, FrameType.SEND_ACK);
    assert.equal((await b.next(FrameType.DELIVER, 5_000)).type, FrameType.DELIVER);
    assert.equal((await bob.sendText(bob.conversationWith(alice), [alice], "to gw-a")).type, FrameType.SEND_ACK);
    assert.equal((await a.next(FrameType.DELIVER, 5_000)).type, FrameType.DELIVER);
  });

  it("a gateway taken for dead while it was only slow registers its connections again", async () => {
    // What a janitor does to a gateway that stalled past its lease: remove its registrations,
    // then say so. The gateway reads its own name and writes them back.
    const { alice, bob, b } = await pair();
    const victim = gwB.server.instanceId;
    const kv = gwA.server.kv;
    assert.notEqual(await gwA.server.directory.cleanUpAfter(victim, async () => {}), null);
    assert.equal(await kv.command("HLEN", `ncp:reg:${bob.accountId}`), 0, "the janitor removed bob's registration");
    await gwA.server.membership.announceDead(victim);
    const deadline = Date.now() + 5_000;
    while ((await kv.command("HLEN", `ncp:reg:${bob.accountId}`)) !== 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(await kv.command("HLEN", `ncp:reg:${bob.accountId}`), 1, "gw-b registered bob again");
    await kv.command("DEL", `ncp:janitor:${victim}`);
    assert.equal((await alice.sendText(alice.conversationWith(bob), [bob], "still here?")).type, FrameType.SEND_ACK);
    assert.equal((await b.next(FrameType.DELIVER, 5_000)).type, FrameType.DELIVER);
  });

  it("cleans up after a gateway that died without leaving: its accounts go offline", async () => {
    // A gateway that crashed: its registration of carol is still in the store, its lease is not.
    const carol = (await gwA.createAccounts(1, `carol${++names}_`))[0];
    const dead = `crashed-${randomBytes(3).toString("hex")}`;
    const kv = gwA.server.kv;
    await kv.command("HSET", `ncp:reg:${carol}`, `1:${dead}:1`, String(Date.now()));
    await kv.command("SADD", `ncp:gwacct:${dead}`, String(carol));
    const snapshot = await gwB.server.directory.presenceSnapshot([carol]);
    assert.equal(snapshot.get(carol)?.online, true, "looks online while the dead gateway's registration stands");

    await kv.command("SADD", "ncp:nodes", dead); // listed, with no lease: membership declares it dead
    const deadline = Date.now() + LEASE_MS + 5_000;
    while (Date.now() < deadline && (await gwB.server.directory.presenceSnapshot([carol])).get(carol)?.online) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await gwB.server.directory.presenceSnapshot([carol])).get(carol)?.online, false, "the janitor removed it");
    await until(async () => (await kv.command("SISMEMBER", "ncp:nodes", dead)) === 0, "the janitor to forget the node");
  });
});
