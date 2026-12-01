// src/fe-link (protocol v1 §11, §13): the front end's outbox, cursors and connection states against a fake socket and
// a fake server that runs the real slot rules. Done-when checks of M1 step 10: the outbox survives a client restart; a
// duplicate re-send gets the stored outcome; wiping the storage makes a new epoch; state transitions match §13.3;
// reset/snap and retired-logId drops work; cmd.retry leads to exactly one apply.
import { afterEach, describe, expect, it } from "vitest";
import { ConnectionState, encodeResFrames, slotKey, type Message, type MessageOf } from "../../src/protocol";
import { connReduce, FeLink, initialConn, MemoryFeStorage, writesSent, type ConnEvent, type FeLinkEvent, type FeLinkOptions, type FeStorage } from "../../src/fe-link";
import { BOT, FakeClock, FakeServer, flush, react, SRV_STREAM } from "./fe-link-harness";

const links: FeLink[] = [];
afterEach(async () => {
  for (const link of links.splice(0)) await link.stop();
});

let epochCounter = 0;
const nextEpoch = () => (++epochCounter).toString(16).padStart(32, "0");

async function openLink(server: FakeServer, storage: FeStorage, clock: FakeClock, over: Partial<FeLinkOptions> = {}): Promise<{ link: FeLink; events: FeLinkEvent[]; states: ConnectionState[] }> {
  const link = await FeLink.open({ storage, dial: server.dial, deviceId: "desktop", feVersion: "3.0.0", clock, newEpoch: nextEpoch, ...over });
  links.push(link);
  const events: FeLinkEvent[] = [];
  const states: ConnectionState[] = [link.state];
  link.on((event) => { events.push(event); if (event.type === "state") states.push(event.status.state); });
  link.subscribe(BOT);
  link.start();
  return { link, events, states };
}

const appliedNs = (server: FakeServer) => server.applied.map((a) => a.slot.n);

describe("outbox durability and resend", () => {
  it("the outbox survives a client restart and is sent on the next attach; each item applies once", async () => {
    const server = new FakeServer();
    server.refuse = true;
    const storage = new MemoryFeStorage();
    const clock = new FakeClock();
    const first = await openLink(server, storage, clock);
    const a = await first.link.submit(BOT, react("m1"));
    const b = await first.link.submit(BOT, react("m2"));
    expect([a.slot.n, b.slot.n]).toEqual([1, 2]);
    // Durable before resolved: both items are in the storage the moment submit resolved.
    expect(storage.snapshot().items.map((item) => item.slot.n)).toEqual([1, 2]);
    expect(first.link.pending(BOT).map((p) => p.state)).toEqual(["waiting", "waiting"]);
    const epoch = first.link.epoch;
    await first.link.stop();

    server.refuse = false;
    const second = await openLink(server, storage, clock);
    expect(second.link.epoch).toBe(epoch);
    expect(second.link.pending(BOT).map((p) => [p.slot.n, p.state])).toEqual([[1, "waiting"], [2, "waiting"]]);
    await flush();
    expect(appliedNs(server)).toEqual([1, 2]);
    expect(server.applied.every((a) => a.slot.originEpoch === epoch)).toBe(true);
    // Delivered items leave the outbox once the stream shows their outcome entries (§13.4).
    expect(second.link.pending(BOT)).toEqual([]);
    expect(storage.snapshot().items).toEqual([]);
    expect((await second.link.submit(BOT, react("m3"))).slot.n).toBe(3);
  });

  it("a duplicate re-send gets the stored outcome, never a second apply", async () => {
    const server = new FakeServer();
    const clock = new FakeClock();
    const storage = new MemoryFeStorage();
    const { link, events } = await openLink(server, storage, clock);
    await flush();
    expect(link.state).toBe("live");
    server.dropReplies = 1; // the cmd.result is lost on the wire
    link.unsubscribe(BOT);  // and no entry shows the outcome either
    const item = await link.submit(BOT, react("m1"));
    await flush();
    expect(appliedNs(server)).toEqual([1]);
    expect(link.pending(BOT).map((p) => p.state)).toEqual(["waiting"]);

    server.kill();
    await flush();
    expect(link.state).toBe("connecting");
    clock.advance(250);
    await flush();
    expect(link.state).toBe("live");
    // The same slot went out twice; the owner answered the second copy with the stored outcome.
    expect(server.copies.map((c) => c.slot.n)).toEqual([1, 1]);
    expect(appliedNs(server)).toEqual([1]);
    expect(outcomesOf(events, item.slot)).toEqual([{ kind: "applied", result: { n: 1 } }]);
    expect(link.pending()).toEqual([]);
  });

  it("wiping the storage makes a new origin epoch; the same storage keeps it", async () => {
    const server = new FakeServer();
    const clock = new FakeClock();
    const storage = new MemoryFeStorage();
    const one = await openLink(server, storage, clock);
    const epoch = one.link.epoch;
    expect(epoch).toMatch(/^[0-9a-f]{32}$/);
    await flush();
    await one.link.submit(BOT, react("m1"));
    await flush();
    await one.link.stop();
    const again = await openLink(server, storage, clock);
    expect(again.link.epoch).toBe(epoch);
    await again.link.stop();

    const wiped = await openLink(server, new MemoryFeStorage(), clock);
    expect(wiped.link.epoch).not.toBe(epoch);
    await flush();
    const item = await wiped.link.submit(BOT, react("m2"));
    expect(item.slot).toMatchObject({ originEpoch: wiped.link.epoch, n: 1 });
    await flush();
    // A new epoch starts its own queue at n = 1: applied, not a slot conflict.
    expect(server.applied.map((a) => [a.slot.originEpoch, a.slot.n])).toEqual([[epoch, 1], [wiped.link.epoch, 1]]);
  });

  it("an item counts as in the outbox only once its write is durable", async () => {
    const server = new FakeServer();
    const clock = new FakeClock();
    const storage = new MemoryFeStorage();
    const { link } = await openLink(server, storage, clock);
    await flush();
    let release!: () => void;
    storage.gate = () => new Promise<void>((resolve) => { release = resolve; });
    const submitted = link.submit(BOT, react("m1"));
    await flush();
    expect(link.pending()).toEqual([]);
    expect(server.copies).toEqual([]);
    storage.gate = null;
    release();
    await submitted;
    await flush();
    expect(server.copies.map((c) => c.slot.n)).toEqual([1]);
  });

  it("a failed write takes no slot number: the next item gets the same n", async () => {
    const server = new FakeServer();
    server.refuse = true;
    const storage = new MemoryFeStorage();
    const { link } = await openLink(server, storage, new FakeClock());
    storage.gate = () => Promise.reject(new Error("disk full"));
    await expect(link.submit(BOT, react("m1"))).rejects.toThrow("disk full");
    storage.gate = null;
    expect((await link.submit(BOT, react("m2"))).slot.n).toBe(1);
  });

  it("the pending marker shows only after ~150 ms without held or an outcome (§13.4)", async () => {
    const server = new FakeServer();
    server.refuse = true;
    const clock = new FakeClock();
    const { link } = await openLink(server, new MemoryFeStorage(), clock);
    await link.submit(BOT, react("m1"));
    expect(link.pending()[0].sending).toBe(false);
    clock.advance(149);
    expect(link.pending()[0].sending).toBe(false);
    clock.advance(1);
    expect(link.pending()[0].sending).toBe(true);
  });

  it("a slot conflict (a cloned storage) moves only the refused item to a new epoch; every command applies once", async () => {
    const server = new FakeServer();
    const clock = new FakeClock();
    const storage = new MemoryFeStorage();
    const one = await openLink(server, storage, clock);
    await flush();
    const clone = new MemoryFeStorage();
    (clone as unknown as { state: unknown }).state = storage.snapshot();
    await one.link.submit(BOT, react("m1"));
    await flush();
    await one.link.stop();
    const two = await openLink(server, clone, clock);
    await flush();
    const item = await two.link.submit(BOT, react("m2", "🎉"));
    expect(item.slot).toMatchObject({ originEpoch: one.link.epoch, n: 1 });
    await flush();
    expect(two.link.epoch).not.toBe(one.link.epoch);
    expect(server.applied.map((a) => [a.slot.originEpoch, a.slot.n, (a.cmd as { emoji: string }).emoji])).toEqual([
      [one.link.epoch, 1, "👍"], [two.link.epoch, 1, "🎉"],
    ]);
    expect(two.link.pending()).toEqual([]);
  });
});

describe("cmd.retry (D49)", () => {
  it("a copy sent to an earlier incarnation waits for the owner's reset, then applies exactly once", async () => {
    const server = new FakeServer();
    const clock = new FakeClock();
    const { link, events } = await openLink(server, new MemoryFeStorage(), clock);
    await flush();
    expect(link.cursor(SRV_STREAM)?.logId).toBe("inc-00000001");
    server.holdResets = true;
    server.restore(); // the front end has not heard of it yet
    const item = await link.submit(BOT, react("m1"));
    await flush();
    expect(server.copies.map((c) => c.inc)).toEqual(["inc-00000001"]);
    expect(server.applied).toEqual([]);
    expect(link.pending()[0].state).toBe("waiting");
    // No re-send until the reset: the retry names an inc the front end does not follow yet.
    await flush();
    expect(server.copies).toHaveLength(1);

    server.releaseResets();
    await flush();
    expect(link.cursor(SRV_STREAM)?.logId).toBe("inc-00000002");
    expect(server.copies.map((c) => c.inc)).toEqual(["inc-00000001", "inc-00000002"]);
    expect(appliedNs(server)).toEqual([1]);
    expect(outcomesOf(events, item.slot)).toEqual([{ kind: "applied", result: { n: 1 } }]);

    // A reconnect re-sends nothing that is resolved.
    server.kill();
    await flush();
    clock.advance(250);
    await flush();
    expect(appliedNs(server)).toEqual([1]);
  });

  it("when the reset comes first, the retry re-sends at once under the new inc", async () => {
    const server = new FakeServer();
    const clock = new FakeClock();
    const { link } = await openLink(server, new MemoryFeStorage(), clock);
    await flush();
    server.dropReplies = 0;
    // Send while the restore happens: the cmd leaves with the old inc, the reset overtakes the retry.
    const pending = link.submit(BOT, react("m1"));
    server.restore();
    await pending;
    await flush();
    expect(appliedNs(server)).toEqual([1]);
    // Whatever copies left with the old inc were answered with cmd.retry; the one that applied carried the new inc.
    expect(server.copies[server.copies.length - 1].inc).toBe("inc-00000002");
    expect(server.copies.every((c) => c.inc === "inc-00000001" || c.inc === "inc-00000002")).toBe(true);
    expect(link.pending()).toEqual([]);
  });

  it("a retry for an item no longer held is ignored", async () => {
    const server = new FakeServer();
    const clock = new FakeClock();
    const { link } = await openLink(server, new MemoryFeStorage(), clock);
    await flush();
    const item = await link.submit(BOT, react("m1"));
    await flush();
    server.send({ t: "cmd.retry", slot: item.slot, inc: "inc-00000009" });
    await flush();
    expect(server.copies).toHaveLength(1);
    expect(appliedNs(server)).toEqual([1]);
  });
});

describe("cursors, reset/snap and retired logIds (§8.3, D50)", () => {
  it("a restore moves the reader through reset + snap; batches, snaps, resets and results of a retired logId are dropped", async () => {
    const server = new FakeServer();
    const clock = new FakeClock();
    const storage = new MemoryFeStorage();
    const { link, events } = await openLink(server, storage, clock);
    await flush();
    await link.submit(BOT, react("m1"));
    await flush();
    const oldLog = link.cursor(BOT)!.logId;
    const oldEntries = server.entries(BOT);
    expect(link.cursor(BOT)!.seq).toBe(oldEntries.length);

    server.restore();
    await flush();
    expect(link.state).toBe("history restored");
    const newLog = link.cursor(BOT)!.logId;
    expect(newLog).not.toBe(oldLog);
    expect(link.retired(BOT).map((r) => r.logId)).toContain(oldLog);
    expect(storage.snapshot().retired[BOT].map((r) => r.logId)).toContain(oldLog);
    expect(storage.snapshot().cursors[BOT].logId).toBe(newLog);

    const before = events.length;
    // A late batch and snap of the old incarnation: dropped.
    server.send(server.batchOf(BOT, oldEntries, "0".repeat(64)));
    server.send({ t: "snap", stream: BOT, logId: oldLog, seq: 99, hash: "a".repeat(64), view: {} });
    // A reset back to the retired logId: dropped.
    server.send({ t: "reset", stream: BOT, logId: oldLog, retired: [{ logId: newLog, keptSeq: 1 }], reason: "restored" });
    await flush();
    expect(events.slice(before).filter((e) => e.type === "entries" || e.type === "snap" || e.type === "reset")).toEqual([]);
    expect(link.cursor(BOT)!.logId).toBe(newLog);

    // A late cmd.result of the retired logId is not an outcome: the item stays unresolved.
    link.unsubscribe(BOT);
    server.dropReplies = 1;
    const item = await link.submit(BOT, react("m2"));
    await flush();
    server.send({ t: "cmd.result", slot: item.slot, outcome: { kind: "applied" }, logId: oldLog, seq: 5 });
    await flush();
    expect(link.pending().map((p) => p.state)).toEqual(["waiting"]);
    // The real result of the current incarnation resolves it.
    server.send({ t: "cmd.result", slot: item.slot, outcome: { kind: "applied" }, logId: newLog, seq: 6 });
    await flush();
    expect(link.pending()).toEqual([]);
  });

  it("an outcome above the retired logId's kept seq shows 'delivered, then lost' (D50)", async () => {
    const server = new FakeServer();
    const clock = new FakeClock();
    const { link } = await openLink(server, new MemoryFeStorage(), clock);
    await flush();
    // Hold the batch back so the item stays "delivered" (its entry not yet shown).
    const realPush = server.push.bind(server);
    server.push = () => {};
    const item = await link.submit(BOT, react("m1"));
    await flush();
    expect(link.pending(BOT).map((p) => [p.state, p.lost])).toEqual([["delivered", false]]);
    server.push = realPush;
    server.restore(0); // the restore kept nothing of the old incarnation
    await flush();
    expect(link.pending(BOT).map((p) => [p.state, p.lost])).toEqual([["delivered", true]]);
    await link.dismiss(item.slot);
    expect(link.pending(BOT)).toEqual([]);
  });

  it("a batch that starts one entry after the next one asks for a re-sub from the cursor (a gap of exactly one entry)", async () => {
    const server = new FakeServer();
    const clock = new FakeClock();
    const { link } = await openLink(server, new MemoryFeStorage(), clock);
    await flush();
    server.push = () => {};
    await link.submit(BOT, react("m1"));
    await link.submit(BOT, react("m2"));
    await flush();
    const entries = server.entries(BOT);
    expect(entries).toHaveLength(2);
    const subsBefore = server.received.filter((m) => m.t === "sub").length;
    server.send(server.batchOf(BOT, [entries[1]], entries[0].hash)); // seq 2 while the cursor is at 0
    await flush();
    const subs = server.received.filter((m) => m.t === "sub");
    expect(subs.length).toBe(subsBefore + 1);
    expect(subs[subs.length - 1]).toMatchObject({ stream: BOT, cursor: { seq: 0 } });
  });
});

describe("connection states (§13.3)", () => {
  it("declares exactly the six reachable states", () => {
    expect([...ConnectionState.options].sort()).toEqual([
      "catching up", "connecting", "history restored", "live", "offline", "update required",
    ]);
  });

  it.each(["machine stale", "gone", "needs pairing"])("rejects %s as a front-end connection state", (state) => {
    expect(ConnectionState.safeParse(state).success).toBe(false);
  });

  it("the reducer follows the table", () => {
    const steps: Array<[ConnEvent, ConnectionState]> = [
      [{ type: "offline" }, "offline"],
      [{ type: "welcome", catching: true }, "catching up"],
      [{ type: "catching", catching: false }, "live"],
      [{ type: "reset" }, "history restored"],
      [{ type: "catching", catching: true }, "history restored"],
      [{ type: "catching", catching: false }, "history restored"],
      [{ type: "restore seen" }, "live"],
      [{ type: "lost" }, "connecting"],
      [{ type: "reset" }, "connecting"],
      [{ type: "offline" }, "offline"],
      [{ type: "welcome", catching: false }, "live"],
      [{ type: "update required", minFeVersion: "3.1.0" }, "update required"],
      [{ type: "welcome", catching: false }, "update required"],
      [{ type: "lost" }, "update required"],
    ];
    let model = initialConn(0);
    expect(model.state).toBe("connecting");
    steps.forEach(([event, state], i) => {
      model = connReduce(model, event, i + 1);
      expect([i, model.state]).toEqual([i, state]);
    });
    expect(model.asOf).toBe(8); // the last attached moment, for "offline · as of <time>"
    expect(writesSent("live") && writesSent("catching up") && writesSent("history restored")).toBe(true);
    expect(writesSent("connecting") || writesSent("offline") || writesSent("update required")).toBe(false);
  });

  it.each(["machine stale", "gone", "needs pairing", "", "unknown", "__proto__"])(
    "keeps writes queued for the unrecognized connection state %j",
    (state) => expect(writesSent(state as ConnectionState)).toBe(false),
  );

  it("ignores events that do not apply to the current attachment", () => {
    const connecting = initialConn(1);
    expect(connReduce(connecting, { type: "catching", catching: true }, 2).catching).toBe(false);
    expect(connReduce(connecting, { type: "reset" }, 2).restoredAt).toBeNull();

    const offline = connReduce(connecting, { type: "offline" }, 3);
    expect(offline).toMatchObject({ state: "offline", since: 3 });
    const catching = connReduce(offline, { type: "welcome", catching: true }, 4);
    expect(catching).toMatchObject({ state: "catching up", offline: false, since: 4 });
    expect(connReduce(catching, { type: "offline" }, 5)).toMatchObject({ state: "catching up", offline: false, since: 4 });
  });

  it("retains the backup time across resets until the notice is dismissed", () => {
    const catching = connReduce(initialConn(0), { type: "welcome", catching: true }, 1);
    const restored = connReduce(catching, { type: "reset", restoredTo: 99 }, 2);
    expect(restored).toMatchObject({ state: "history restored", restoredAt: 2, restoredTo: 99 });
    const resetAgain = connReduce(restored, { type: "reset" }, 3);
    expect(resetAgain).toMatchObject({ state: "history restored", restoredAt: 3, restoredTo: 99 });
    expect(connReduce(resetAgain, { type: "restore seen" }, 4))
      .toMatchObject({ state: "catching up", restoredAt: null, restoredTo: null });
  });

  it("clears attachment and catch-up when the link is lost or needs an update", () => {
    const catching = connReduce(initialConn(0), { type: "welcome", catching: true }, 1);
    const lost = connReduce(catching, { type: "lost" }, 2);
    expect(lost).toMatchObject({ state: "connecting", attached: false, catching: false, asOf: 2 });
    expect(connReduce(lost, { type: "lost" }, 3).asOf).toBe(2);
    expect(connReduce(catching, { type: "update required", minFeVersion: "9.0.0" }, 4))
      .toMatchObject({ state: "update required", attached: false, catching: false, minFeVersion: "9.0.0" });
  });

  it("the link goes connecting → catching up → live → history restored → live → connecting → offline → live", async () => {
    const server = new FakeServer();
    const clock = new FakeClock();
    const { link, states } = await openLink(server, new MemoryFeStorage(), clock);
    await flush();
    expect(states).toEqual(["connecting", "catching up", "live"]);
    server.restore();
    await flush();
    expect(link.state).toBe("history restored");
    expect(link.status.restoredAt).toBe(clock.now());
    link.dismissRestored();
    expect(link.state).toBe("live");
    server.refuse = true;
    server.kill();
    await flush();
    expect(link.state).toBe("connecting");
    // Writes made now wait in the outbox.
    await link.submit(BOT, react("m1"));
    expect(link.pending()[0].state).toBe("waiting");
    clock.advance(10_000);
    await flush();
    expect(link.state).toBe("offline");
    server.refuse = false;
    clock.advance(5_000);
    await flush();
    expect(link.state).toBe("live");
    expect(appliedNs(server)).toEqual([1]);
    expect(states.slice(3)).toEqual(["history restored", "live", "connecting", "offline", "live"]);
  });

});

/** The outcome events the link emitted for a slot (exactly one is expected). */
function outcomesOf(events: FeLinkEvent[], slot: Parameters<typeof slotKey>[0]) {
  return events.filter((e): e is Extract<FeLinkEvent, { type: "outcome" }> => e.type === "outcome" && slotKey(e.item.slot) === slotKey(slot)).map((e) => e.item.outcome);
}

it("clears live state and the persisted cursor only for the failed subscription, including after restart", async () => {
  const server = new FakeServer();
  const storage = new MemoryFeStorage();
  const clock = new FakeClock();
  const other = "bot:b2";
  const { link, events } = await openLink(server, storage, clock);
  link.subscribe(other);
  await flush();
  const first = link.cursor(BOT);
  const unaffected = link.cursor(other);
  expect(first).not.toBeNull();
  expect(unaffected).not.toBeNull();
  server.send({ t: "live", stream: BOT, turnId: "t1", seg: 0, rev: 1, at: 0, text: "one" });
  server.send({ t: "live", stream: other, turnId: "t2", seg: 0, rev: 1, at: 0, text: "two" });
  await flush();
  expect(link.live(BOT)?.view.text).toBe("one");
  expect(link.live(other)?.view.text).toBe("two");

  // Unfollowing keeps the durable cursor for later. A late error for that subscription is ignored.
  link.unsubscribe(other);
  server.send({ t: "sub.error", stream: other, code: "internal" });
  await flush();
  expect(link.cursor(other)).toEqual(unaffected);
  expect(events).not.toContainEqual({ type: "message", message: { t: "sub.error", stream: other, code: "internal" } });
  link.subscribe(other);
  await flush();
  server.send({ t: "live", stream: other, turnId: "t2", seg: 0, rev: 1, at: 0, text: "two" });
  await flush();

  server.send({ t: "sub.error", stream: BOT, code: "too_large" });
  await flush();
  expect(link.cursor(BOT)).toBeNull();
  expect(link.live(BOT)).toBeNull();
  expect(link.cursor(other)).toEqual(unaffected);
  expect(link.live(other)?.view.text).toBe("two");
  await link.stop();

  const restarted = await FeLink.open({ storage, dial: server.dial, deviceId: "desktop", feVersion: "3.0.0", clock, newEpoch: nextEpoch });
  links.push(restarted);
  expect(restarted.cursor(BOT)).toBeNull();
  expect(restarted.cursor(other)).toEqual(unaffected);
});

it("reassembles a large history page and refuses a reply for a different stream or request", async () => {
  const server = new FakeServer();
  const { link } = await openLink(server, new MemoryFeStorage(), new FakeClock());
  await flush();
  const logId = link.cursor(BOT)!.logId;
  const line = { id: "m", role: "bot" as const, text: "字\n".repeat(80_000), time: new Date(0).toISOString() };
  let replies = 0;
  server.onMessage = (request) => {
    if (request.t !== "history") return;
    const reply = ++replies;
    const page: MessageOf<"history.page"> = {
      t: "history.page", req: reply === 3 ? "different" : request.req, stream: reply === 2 ? "bot:b2" : request.stream,
      logId, messages: [line], hasMore: false, older: 0,
    };
    const encoded = encodeResFrames({ t: "res", req: request.req, ok: true, result: page }, "server", { local: true });
    if (!encoded.ok) throw new Error(encoded.detail);
    expect(encoded.texts.length).toBeGreaterThan(1);
    for (const text of encoded.texts) server.send(JSON.parse(text) as Message);
  };
  await expect(link.history(BOT, "anchor")).resolves.toMatchObject({ stream: BOT, logId, messages: [line] });
  await expect(link.history(BOT, "anchor")).rejects.toThrow("invalid history page");
  await expect(link.history(BOT, "anchor")).rejects.toThrow("invalid history page");
});

describe("a req answer too large for one frame (M1 demo bug 1: plugins.web)", () => {
  it("is joined from its res.parts into the request's result; parts out of order fail the request instead of hanging it", async () => {
    const server = new FakeServer();
    const clock = new FakeClock();
    const { link } = await openLink(server, new MemoryFeStorage(), clock);
    await flush();
    const result = { specs: [{ name: "botling.note", source: "x".repeat(700_000) }, { name: "ccb-latex", source: "é\"".repeat(150_000) }] };
    let reorder = false;
    server.onMessage = (message) => {
      if (message.t !== "req") return;
      const frames = encodeResFrames({ t: "res", req: message.req, ok: true, result }, "server", { local: true });
      if (!frames.ok) throw new Error(frames.detail);
      const parts = frames.texts.map((text) => JSON.parse(text));
      if (reorder) parts.reverse();
      for (const part of parts) server.send(part);
    };
    const answer = link.request({ type: "plugins.web" });
    await flush();
    await expect(answer).resolves.toEqual(result);
    reorder = true;
    const broken = link.request({ type: "plugins.web" }).then(() => null, (error: Error) => error);
    await flush();
    expect((await broken)?.message).toMatch(/out of order/);
  });
});

describe("cancel answers (D59)", () => {
  it("cancel.noted marks the waiting item; its outcome then comes as cancelled and clears the mark; a cancel too late gets the stored result", async () => {
    const server = new FakeServer();
    const clock = new FakeClock();
    const { link, events } = await openLink(server, new MemoryFeStorage(), clock);
    await flush();
    // Keep the item undecided at the owner: its first copy names an incarnation the front end has not heard of yet.
    server.holdResets = true;
    server.restore();
    const item = await link.submit(BOT, react("m1"));
    await flush();
    expect(link.pending()[0]).toMatchObject({ state: "waiting" });
    expect(link.pending()[0].cancelNoted).toBeUndefined();
    await link.cancel(item.slot);
    await flush();
    expect(server.received.filter((m) => m.t === "cancel")).toHaveLength(1);
    expect(link.pending()[0]).toMatchObject({ state: "waiting", cancelNoted: true });

    server.releaseResets();
    await flush();
    expect(server.applied).toEqual([]);
    expect(outcomesOf(events, item.slot)).toEqual([{ kind: "cancelled" }]);
    expect(link.pending()[0]).toMatchObject({ state: "not sent", reason: "cancelled" });
    expect(link.pending()[0].cancelNoted).toBeUndefined();

    // A stray cancel.noted for an item already resolved changes nothing.
    const noted = events.filter((e) => e.type === "pending").length;
    server.send({ t: "cancel.noted", slot: item.slot });
    await flush();
    expect(link.pending()[0].cancelNoted).toBeUndefined();
    expect(events.filter((e) => e.type === "pending").length).toBe(noted);
  });
});
