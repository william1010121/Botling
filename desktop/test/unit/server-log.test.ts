// Botling 3 bot log streams (src/server/log, protocol v1 §8.1, §8.3, §8.4, §7.6, D50): append with the hash chain
// inside writer transactions, cursors, snap, history, reset on a foreign or retired logId, rewind detection, eviction,
// and the reader window. The random sequences are in server-log-property.test.ts.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BotSnapView, encodeFrame, Entry, FRAME_LIMIT, GENESIS_HASH, MESSAGES, type Message, type StreamId } from "../../src/protocol";
import {
  appendEntries, ENTRY_BYTES_LIMIT, ensureStream, evictEntries, hashEntry, listRetired, LogHub, LogError, nextHlc, readEntries,
  readHistory, readSnap, readStream, retireStream, SnapTooLargeError, verifyChain, verifyStream,
} from "../../src/server/log";
import { openServerStore } from "../../src/server/store";
import { FakeFe, message, quickStore, type QuickStore } from "./server-log-helpers";

const A = "bot:alpha" as StreamId;
const B = "bot:beta" as StreamId;
const stores: QuickStore[] = [];
const hubs: LogHub[] = [];
function setup(options: ConstructorParameters<typeof LogHub>[1] = {}) {
  const store = quickStore();
  stores.push(store);
  const hub = new LogHub(store, options);
  hubs.push(hub);
  return { store, hub };
}
afterEach(async () => {
  for (const hub of hubs.splice(0)) hub.close();
  for (const store of stores.splice(0)) await store.close();
});

const added = (botId: string, id: string, text?: string) => ({ kind: "message.added", body: { botId, message: message(id, text) } });
async function open(store: QuickStore, ...streams: StreamId[]) {
  await store.submit((db) => { for (const stream of streams) ensureStream(db, stream); });
}
async function fill(hub: LogHub, stream: StreamId, count: number, prefix = "m") {
  const botId = stream.slice(4);
  for (let i = 0; i < count; i++) await hub.append(stream, [added(botId, `${prefix}${i}`)]);
}
const head = (store: QuickStore, stream: StreamId) => readStream(store.db, stream)!;

describe("append and the hash chain (§8.1)", () => {
  it("numbers entries gaplessly per (stream, logId), chains their hashes and keeps head/headHash", async () => {
    const { store, hub } = setup();
    await open(store, A, B);
    const first = await hub.append(A, [added("alpha", "a1"), added("alpha", "a2")]);
    const other = await hub.append(B, [added("beta", "b1")]);
    const third = await hub.append(A, [{ kind: "message.removed", body: { botId: "alpha", messageId: "a1" } }]);
    expect(first.map((e) => e.seq)).toEqual([1, 2]);
    expect(other.map((e) => e.seq)).toEqual([1]);
    expect(third[0].seq).toBe(3);
    const all = [...first, ...third];
    for (const entry of all) expect(Entry.safeParse(entry).success).toBe(true);
    expect(first[0].hash).toBe(hashEntry(GENESIS_HASH, first[0]));
    expect(verifyChain(GENESIS_HASH, all)).toEqual({ ok: true, lastHash: third[0].hash });
    expect(head(store, A)).toMatchObject({ head: 3, headHash: third[0].hash, tail: 0 });
    expect(verifyStream(store.db, A).ok).toBe(true);
    expect(verifyStream(store.db, B).ok).toBe(true);
    // Stored entries read back exactly as appended.
    expect(readEntries(store.db, A, 1, { maxEntries: 10, maxBytes: 1e9 }).entries).toEqual(all);
  });

  it("hashes an entry's slot with it, as whoever checks the whole entry does", async () => {
    const { store, hub } = setup();
    await open(store, A);
    const slot = { origin: "desktop" as const, originEpoch: "ab".repeat(16), target: A, n: 1 };
    const [entry] = await hub.append(A, [{ ...added("alpha", "a1"), slot }]);
    expect(entry.slot).toEqual(slot);
    expect(entry.hash).toBe(hashEntry(GENESIS_HASH, entry));
    expect(verifyStream(store.db, A).ok).toBe(true);
  });

  it("detects a changed, missing or reordered entry", async () => {
    const { store, hub } = setup();
    await open(store, A);
    await fill(hub, A, 5);
    store.db.prepare("UPDATE entries SET body = ? WHERE stream = ? AND seq = 3").run(JSON.stringify({ botId: "alpha", message: message("m2", "forged") }), A);
    expect(verifyStream(store.db, A)).toEqual({ ok: false, seq: 3, reason: "hash" });
    const entries = readEntries(store.db, A, 1, { maxEntries: 10, maxBytes: 1e9 }).entries;
    expect(verifyChain(GENESIS_HASH, [entries[0], entries[2]])).toMatchObject({ ok: false, reason: "gap" });
    store.db.prepare("DELETE FROM entries WHERE stream = ? AND seq = 4").run(A);
    expect(verifyStream(store.db, A)).toMatchObject({ ok: false });
  });

  it("appends only inside a writer command, and a failing command leaves no entry and no head change", async () => {
    const { store, hub } = setup();
    await open(store, A);
    await fill(hub, A, 2);
    expect(() => appendEntries(store.db, A, [added("alpha", "x")])).toThrow(LogError);
    await expect(store.submit((db) => { appendEntries(db, A, [added("alpha", "x")]); throw new Error("handler failed"); })).rejects.toThrow("handler failed");
    expect(head(store, A).head).toBe(2);
    expect(store.db.prepare("SELECT count(*) AS n FROM entries").get()!.n).toBe(2);
    expect(store.db.prepare("SELECT count(*) AS n FROM messages").get()!.n).toBe(2);
    // Several commands in one group commit still chain in order.
    const results = await Promise.all([1, 2, 3].map((i) => store.submit((db) => appendEntries(db, A, [added("alpha", `g${i}`)]))));
    expect(results.map((r) => r[0].seq)).toEqual([3, 4, 5]);
    expect(verifyStream(store.db, A).ok).toBe(true);
  });

  it("refuses unknown kinds, bodies of another bot, entries too big for a frame, and unknown or foreign streams", async () => {
    const { store } = setup();
    await open(store, A);
    const append = (items: Parameters<typeof appendEntries>[2], stream = A) => store.submit((db) => appendEntries(db, stream, items));
    await expect(append([{ kind: "nonsense", body: {} }])).rejects.toMatchObject({ code: "invalid entry" });
    await expect(append([{ kind: "turn.delta", body: { botId: "alpha", turnId: "t", messageId: "m", text: "x" } }])).rejects.toMatchObject({ code: "invalid entry" });
    await expect(append([added("beta", "x")])).rejects.toMatchObject({ code: "invalid entry" });
    await expect(append([added("alpha", "x", "y".repeat(ENTRY_BYTES_LIMIT))])).rejects.toMatchObject({ code: "too large" });
    await expect(append([added("ghost", "x")], "bot:ghost" as StreamId)).rejects.toMatchObject({ code: "unknown stream" });
    await store.submit((db) => db.prepare("INSERT INTO streams (stream, owner, logId, head, state) VALUES ('bot:peer', 'other', 'peerlog0001', 0, 'live')").run());
    await expect(append([added("peer", "x")], "bot:peer" as StreamId)).rejects.toMatchObject({ code: "not own" });
    expect(head(store, A).head).toBe(0);
  });

  it("gives entries a hybrid clock that never goes back", () => {
    expect(nextHlc(null, 1000)).toEqual({ ms: 1000, c: 0 });
    expect(nextHlc({ ms: 1000, c: 0 }, 900)).toEqual({ ms: 1000, c: 1 });
    expect(nextHlc({ ms: 1000, c: 0xffff }, 1000)).toEqual({ ms: 1001, c: 0 });
    expect(nextHlc({ ms: 1000, c: 3 }, 2000)).toEqual({ ms: 2000, c: 0 });
  });

  it("keeps the messages read model with the log: updates keep their place, removals go", async () => {
    const { store, hub } = setup();
    await open(store, A);
    await fill(hub, A, 3);
    await hub.append(A, [{ kind: "message.updated", body: { botId: "alpha", message: message("m0", "edited") } }, { kind: "message.removed", body: { botId: "alpha", messageId: "m1" } }]);
    const snap = readSnap(store.db, A)!;
    const view = BotSnapView.parse(snap.frame.view);
    expect(view.messages.map((m) => [m.id, m.text])).toEqual([["m0", "edited"], ["m2", "line m2"]]);
    expect(snap.frame.seq).toBe(5);
  });
});

describe("readers: sub, batches, ack and the window (§8.3, §10.4)", () => {
  it("a first open gets a snap, then new entries pushed as batches", async () => {
    const { store, hub } = setup();
    await store.submit((db) => {
      ensureStream(db, A);
      db.prepare("INSERT INTO bots (botId, settings, unread, model, liveTurnId, liveText, liveAt) VALUES ('alpha', '{\"x\":1}', 2, 'opus', 't1', 'so far', 5)").run();
      db.prepare("INSERT INTO cards (botId, cardId, rev, state, body) VALUES ('alpha', 'c1', 1, 'open', '{\"kind\":\"approval\"}'), ('alpha', 'c2', 1, 'done', '{}')").run();
    });
    await fill(hub, A, 2);
    const fe = new FakeFe("fe");
    const reader = hub.attach(fe.receive);
    expect(await reader.sub(A, null)).toEqual({ ok: true });
    expect(fe.frames.map((f) => f.t)).toEqual(["snap"]);
    const view = BotSnapView.parse((fe.frames[0] as Extract<Message, { t: "snap" }>).view);
    expect(view.bot).toEqual({ botId: "alpha", head: 2, unread: 2, model: "opus", settings: { x: 1 }, live: { turnId: "t1", text: "so far", at: 5 } });
    expect(view.cards).toEqual([{ cardId: "c1", rev: 1, state: "open", body: { kind: "approval" } }]);
    expect(view.messages.map((m) => m.id)).toEqual(["m0", "m1"]);
    expect(view.history).toEqual({ hasMore: false, older: 0 });
    await hub.append(A, [added("alpha", "n1"), added("alpha", "n2")]);
    expect(fe.frames.map((f) => f.t)).toEqual(["snap", "batch"]);
    expect(fe.cursor(A)).toEqual({ logId: head(store, A).logId, seq: 4 });
    expect(fe.hash(A)).toBe(head(store, A).headHash);
    expect(fe.violations).toEqual([]);
  });

  it("a cursor of the current logId resumes from seq + 1 with the right prevHash, never resending", async () => {
    const { store, hub } = setup();
    await open(store, A);
    await fill(hub, A, 6);
    const entries = readEntries(store.db, A, 1, { maxEntries: 10, maxBytes: 1e9 }).entries;
    const fe = new FakeFe("fe");
    fe.forceCursor(A, { logId: head(store, A).logId, seq: 4 }, entries[3].hash);
    const reader = hub.attach(fe.receive);
    await reader.sub(A, fe.cursor(A));
    expect(fe.frames).toHaveLength(1);
    expect(fe.frames[0]).toMatchObject({ t: "batch", from: 5, to: 6, prevHash: entries[3].hash, more: false });
    // At the head: nothing to send.
    await reader.sub(A, fe.cursor(A));
    expect(fe.frames).toHaveLength(1);
    expect(fe.violations).toEqual([]);
  });

  it("sends at most a page unacknowledged; ack asks for the next one; a reader at the head is pushed until the window fills", async () => {
    const { store, hub } = setup({ pageEntries: 10 });
    await open(store, A);
    await fill(hub, A, 25);
    const fe = new FakeFe("fe");
    fe.forceCursor(A, { logId: head(store, A).logId, seq: 0 }, GENESIS_HASH);
    const reader = hub.attach(fe.receive);
    await reader.sub(A, fe.cursor(A));
    expect(fe.cursor(A)!.seq).toBe(10);
    expect((fe.frames.at(-1) as Extract<Message, { t: "batch" }>).more).toBe(true);
    reader.ack(A, { logId: "otherlogid01", seq: 10 }); // another incarnation's ack: ignored
    reader.ack(A, { logId: head(store, A).logId, seq: 99 }); // beyond what was sent: ignored
    expect(fe.cursor(A)!.seq).toBe(10);
    reader.ack(A, fe.cursor(A)!);
    expect(fe.cursor(A)!.seq).toBe(20);
    reader.ack(A, { logId: head(store, A).logId, seq: 15 }); // a partial ack frees part of the window
    expect(fe.cursor(A)!.seq).toBe(25);
    reader.ack(A, fe.cursor(A)!);
    await fill(hub, A, 12, "p"); // pushed without asking, until 10 are unacknowledged
    expect(fe.cursor(A)!.seq).toBe(35);
    reader.ack(A, fe.cursor(A)!);
    expect(fe.cursor(A)!.seq).toBe(37);
    expect(fe.violations).toEqual([]);
  });

  it("cuts batches so every frame fits 256 KiB, and the byte window holds back big entries", async () => {
    const { store, hub } = setup({ pageBytes: 400 * 1024 });
    await open(store, A);
    for (let i = 0; i < 6; i++) await hub.append(A, [added("alpha", `big${i}`, "z".repeat(100_000))]);
    const fe = new FakeFe("fe");
    fe.forceCursor(A, { logId: head(store, A).logId, seq: 0 }, GENESIS_HASH);
    const reader = hub.attach(fe.receive);
    await reader.sub(A, fe.cursor(A));
    const batches = fe.frames as Array<Extract<Message, { t: "batch" }>>;
    expect(batches.length).toBeGreaterThan(1);
    expect(fe.cursor(A)!.seq).toBe(5); // pushed while under 400 KiB unacknowledged: 4 × ~100 KB leave room, the 5th fills it
    reader.ack(A, fe.cursor(A)!);
    expect(fe.cursor(A)!.seq).toBe(6);
    expect(fe.violations).toEqual([]);
  });

  it("unsub and close stop every push", async () => {
    const { store, hub } = setup();
    await open(store, A, B);
    const fe = new FakeFe("fe");
    const reader = hub.attach(fe.receive);
    await reader.sub(A, null);
    await reader.sub(B, null);
    reader.unsub(A);
    await fill(hub, A, 1);
    await fill(hub, B, 1);
    expect(fe.frames.map((f) => f.t)).toEqual(["snap", "snap", "batch"]);
    reader.close();
    await fill(hub, B, 1);
    expect(fe.frames).toHaveLength(3);
    expect(await reader.sub(B, null)).toEqual({ ok: false, reason: "closed" });
  });

  it("refuses unknown streams and table streams", async () => {
    const { hub } = setup();
    const reader = hub.attach(() => {});
    expect(await reader.sub("bot:none" as StreamId, null)).toEqual({ ok: false, reason: "unknown stream" });
    expect(await reader.sub("srv:x" as StreamId, null)).toEqual({ ok: false, reason: "not a bot stream" });
  });
});

describe("reset and rewind (§7.6, §8.3, D50)", () => {
  it("a foreign logId yields reset (listing it) + snap of the current incarnation", async () => {
    const { store, hub } = setup();
    await open(store, A);
    await fill(hub, A, 3);
    const fe = new FakeFe("fe");
    fe.forceCursor(A, { logId: "foreignlog01", seq: 2 });
    const reader = hub.attach(fe.receive);
    await reader.sub(A, fe.cursor(A));
    expect(fe.frames.map((f) => f.t)).toEqual(["reset", "snap"]);
    expect(fe.frames[0]).toMatchObject({ logId: head(store, A).logId, retired: [{ logId: "foreignlog01", keptSeq: 0 }], reason: "restored" });
    expect(fe.frames[1]).toMatchObject({ logId: head(store, A).logId, seq: 3, hash: head(store, A).headHash });
    expect(fe.violations).toEqual([]);
  });

  it("a retired logId yields reset listing every retired logId with its kept seq; readers never go back", async () => {
    const { store, hub } = setup();
    await open(store, A);
    await fill(hub, A, 3);
    const first = head(store, A).logId;
    const watcher = new FakeFe("watcher");
    const watching = hub.attach(watcher.receive);
    await watching.sub(A, null);
    const retiredOnce = await store.submit((db) => retireStream(db, A, "restored"));
    hub.retiredUnder([[A, first]]); // a restore in this process: subscribed readers are reset at once
    expect(watcher.frames.map((f) => f.t)).toEqual(["snap", "reset", "snap"]);
    await fill(hub, A, 2, "n"); // seq goes on: 4, 5 in the new incarnation, chained to entry 3
    const second = head(store, A).logId;
    await store.submit((db) => retireStream(db, A, "restored"));
    expect(listRetired(store.db, A)).toEqual([
      { logId: first, keptSeq: 3, reason: "restored" }, { logId: second, keptSeq: 5, reason: "restored" },
    ]);
    expect(retiredOnce.logId).toBe(second);
    expect(verifyStream(store.db, A).ok).toBe(true);
    const fe = new FakeFe("fe");
    fe.forceCursor(A, { logId: first, seq: 3 });
    const reader = hub.attach(fe.receive);
    await reader.sub(A, fe.cursor(A));
    expect(fe.frames.map((f) => f.t)).toEqual(["reset", "snap"]);
    expect(fe.frames[0]).toMatchObject({ logId: head(store, A).logId, retired: [{ logId: first, keptSeq: 3 }, { logId: second, keptSeq: 5 }] });
    // The reader now holds the new logId; a late frame of an old one would be dropped by it (FakeFe checks).
    await fill(hub, A, 1, "z");
    expect(fe.cursor(A)).toEqual({ logId: head(store, A).logId, seq: 6 });
    expect(fe.violations).toEqual([]);
    // Entries of all incarnations still verify as one chain; each carries its own logId.
    const logIds = readEntries(store.db, A, 1, { maxEntries: 10, maxBytes: 1e9 }).entries.map((e) => e.logId);
    expect(logIds).toEqual([first, first, first, second, second, head(store, A).logId]);
  });

  it("a cursor beyond the head is a rewind: every own stream gets a new logId, readers get reset + snap", async () => {
    let onRewind = 0;
    const { store, hub } = setup({ onRewind: (db) => { onRewind++; expect(db.inTransaction).toBe(true); } });
    await open(store, A, B);
    await fill(hub, A, 3);
    await fill(hub, B, 2);
    const oldA = head(store, A).logId;
    const oldB = head(store, B).logId;
    const other = new FakeFe("other");
    const otherReader = hub.attach(other.receive);
    await otherReader.sub(B, null);
    const fe = new FakeFe("fe");
    fe.forceCursor(A, { logId: oldA, seq: 7 }); // it saw 7 of this incarnation, the store holds 3
    const reader = hub.attach(fe.receive);
    const second = new FakeFe("second");
    second.forceCursor(A, { logId: oldA, seq: 9 });
    const secondReader = hub.attach(second.receive);
    await Promise.all([reader.sub(A, fe.cursor(A)), secondReader.sub(A, second.cursor(A))]);
    expect(onRewind).toBe(1); // two readers noticed at once: one rewind
    expect(head(store, A).logId).not.toBe(oldA);
    expect(head(store, B).logId).not.toBe(oldB);
    expect(listRetired(store.db, A)).toEqual([{ logId: oldA, keptSeq: 3, reason: "rewind" }]);
    for (const seen of [fe, second]) {
      expect(seen.frames.map((f) => f.t)).toEqual(["reset", "snap"]);
      expect(seen.frames[0]).toMatchObject({ reason: "rewind", retired: [{ logId: oldA, keptSeq: 3 }] });
      expect(seen.cursor(A)).toEqual({ logId: head(store, A).logId, seq: 3 });
    }
    expect(other.frames.map((f) => f.t)).toEqual(["snap", "reset", "snap"]);
    expect(other.cursor(B)).toEqual({ logId: head(store, B).logId, seq: 2 });
    for (const seen of [fe, second, other]) expect(seen.violations).toEqual([]);
  });
});

describe("eviction", () => {
  it("serves readers from the tail with its hash, gives readers behind it a snap, and keeps the chain verifiable", async () => {
    const { store, hub } = setup();
    await open(store, A);
    await fill(hub, A, 8);
    const entries = readEntries(store.db, A, 1, { maxEntries: 10, maxBytes: 1e9 }).entries;
    expect(await hub.evict(A, 5)).toBe(5);
    expect(head(store, A)).toMatchObject({ tail: 5, tailHash: entries[4].hash, head: 8 });
    expect(await hub.evict(A, 3)).toBe(0);
    expect(verifyStream(store.db, A).ok).toBe(true);
    const atTail = new FakeFe("tail");
    atTail.forceCursor(A, { logId: head(store, A).logId, seq: 5 }, entries[4].hash);
    await hub.attach(atTail.receive).sub(A, atTail.cursor(A));
    expect(atTail.frames.map((f) => f.t)).toEqual(["batch"]);
    expect(atTail.cursor(A)!.seq).toBe(8);
    const behind = new FakeFe("behind");
    behind.forceCursor(A, { logId: head(store, A).logId, seq: 2 }, entries[1].hash);
    await hub.attach(behind.receive).sub(A, behind.cursor(A));
    expect(behind.frames.map((f) => f.t)).toEqual(["snap"]);
    expect(behind.cursor(A)!.seq).toBe(8);
    // Evicting everything, then appending, still chains from the tail.
    await hub.evict(A, 100);
    expect(head(store, A)).toMatchObject({ tail: 8, head: 8 });
    await fill(hub, A, 2, "n");
    expect(verifyStream(store.db, A).ok).toBe(true);
    expect(atTail.cursor(A)!.seq).toBe(10);
    for (const seen of [atTail, behind]) expect(seen.violations).toEqual([]);
  });

  it("a reader whose unsent entries were evicted under it gets a snap", async () => {
    const { store, hub } = setup({ pageEntries: 3 });
    await open(store, A);
    await fill(hub, A, 10);
    const fe = new FakeFe("fe");
    fe.forceCursor(A, { logId: head(store, A).logId, seq: 0 }, GENESIS_HASH);
    const reader = hub.attach(fe.receive);
    await reader.sub(A, fe.cursor(A));
    expect(fe.cursor(A)!.seq).toBe(3);
    await store.submit((db) => evictEntries(db, A, 7));
    reader.ack(A, fe.cursor(A)!);
    expect(fe.frames.at(-1)!.t).toBe("snap");
    expect(fe.cursor(A)!.seq).toBe(10);
    expect(fe.violations).toEqual([]);
  });
});

describe("snap and history paging (§8.4)", () => {
  it("history walks back page by page from the snap's first line, and answers null for an unknown line", async () => {
    const { store, hub } = setup();
    await open(store, A);
    await fill(hub, A, 40);
    const snap = readSnap(store.db, A)!;
    const view = BotSnapView.parse(snap.frame.view);
    expect(view.messages).toHaveLength(40);
    const seen: string[] = [];
    let before = "m20";
    for (;;) {
      const page = readHistory(store.db, { t: "history", req: "r1", stream: A, before, bytes: 1024 })!;
      expect(MESSAGES["history.page"].safeParse(page).success).toBe(true);
      expect(page.logId).toBe(snap.frame.logId);
      seen.unshift(...page.messages.map((m) => m.id));
      expect(page.older).toBe(Number(page.messages[0].id.slice(1)));
      if (!page.hasMore) break;
      before = page.messages[0].id;
    }
    expect(seen).toEqual(Array.from({ length: 20 }, (_, i) => `m${i}`));
    expect(readHistory(store.db, { t: "history", req: "r2", stream: A, before: "nope" })).toBeNull();
    expect(readHistory(store.db, { t: "history", req: "r3", stream: "bot:none" as StreamId, before: "m1" })).toBeNull();
  });

  it("leaves an oversized card body and settings on disk while preserving the full history line", async () => {
    const { store, hub } = setup();
    await open(store, A);
    const card = { ...message("card", "問題\n".repeat(30_000)), choices: [{ label: "Yes", detail: null, recommended: false, action: null }] };
    const settings = JSON.stringify({ note: "字\n".repeat(60_000) });
    await hub.append(A, [{ kind: "message.added", body: { botId: "alpha", message: card } }]);
    await hub.append(A, [added("alpha", "m1", "字\n".repeat(20_000))]);
    await store.submit((db) => {
      db.prepare("INSERT INTO bots (botId, settings) VALUES ('alpha', ?)").run(settings);
      // A legacy card record can hold more than its chat line.
      db.prepare("UPDATE cards SET body = ? WHERE botId = 'alpha' AND cardId = 'card'").run(settings);
    });
    const snap = readSnap(store.db, A)!.frame;
    const view = BotSnapView.parse(snap.view);
    expect(Buffer.byteLength(JSON.stringify(snap))).toBeLessThan(FRAME_LIMIT);
    expect(view.bot?.settings).toBeNull();
    expect(view.cards).toEqual([{ cardId: "card", rev: 1, state: "open", body: null }]);
    expect(view.messages.map((line) => line.id)).toEqual(["m1"]);
    expect(view.history).toEqual({ hasMore: true, older: 1 });
    expect(readHistory(store.db, { t: "history", req: "r1", stream: A, before: "m1" })?.messages).toEqual([card]);
    expect(store.db.prepare("SELECT body FROM cards WHERE botId = 'alpha' AND cardId = 'card'").get()?.body).toBe(settings);
    expect(store.db.prepare("SELECT settings FROM bots WHERE botId = 'alpha'").get()?.settings).toBe(settings);
  });

  it("sends exactly 262144 bytes of schema-valid snap and refuses one byte more", async () => {
    const { store } = setup();
    const maxStream = `bot:${"a".repeat(64)}` as StreamId;
    await open(store, maxStream);
    const botId = maxStream.slice(4);
    const id = "m".repeat(64);
    const line = message(id, "字\n".repeat(45_000));
    const write = (body: typeof line) => store.submit((db) => db.prepare(
      "INSERT OR REPLACE INTO messages (botId, msgId, rev, seq, body) VALUES (?, ?, 1, 1, ?)",
    ).run(botId, id, JSON.stringify(body)));
    await write(line);
    const bytes = Buffer.byteLength(JSON.stringify(readSnap(store.db, maxStream)!.frame));
    line.text += "x".repeat(FRAME_LIMIT - bytes);
    await write(line);
    const frame = readSnap(store.db, maxStream)!.frame;
    expect(BotSnapView.parse(frame.view).messages).toEqual([line]);
    expect(Buffer.byteLength(JSON.stringify(frame))).toBe(FRAME_LIMIT);
    expect(encodeFrame(frame, "server", { local: true }).ok).toBe(true);
    const oversized = { ...line, text: line.text + "x" };
    expect(BotSnapView.parse({ ...frame.view, messages: [oversized] }).messages).toEqual([oversized]);
    expect(encodeFrame({ ...frame, view: { ...frame.view, messages: [oversized] } }, "server", { local: true })).toMatchObject({ ok: false, reason: "too-large" });
    await write({ ...line, text: line.text + "x" });
    expect(() => readSnap(store.db, maxStream)).toThrow(SnapTooLargeError);
  });

  it("keeps the latest message and paging anchor when one card reference would overflow the snap", async () => {
    const { store, hub } = setup();
    await open(store, A);
    const older = message("older", "卡".repeat(45_000), "bot");
    const latest = message("latest", "字\n".repeat(45_000));
    await hub.append(A, [added("alpha", older.id), added("alpha", latest.id)]);
    await store.submit((db) => {
      const update = db.prepare("UPDATE messages SET body = ? WHERE botId = 'alpha' AND msgId = ?");
      update.run(JSON.stringify(older), older.id);
      update.run(JSON.stringify(latest), latest.id);
    });
    const before = readSnap(store.db, A)!.frame;
    expect(BotSnapView.parse(before.view).history).toEqual({ hasMore: true, older: 1 });
    latest.text += "x".repeat(FRAME_LIMIT - Buffer.byteLength(JSON.stringify(before)));
    await store.submit((db) => {
      db.prepare("UPDATE messages SET body = ? WHERE botId = 'alpha' AND msgId = 'latest'").run(JSON.stringify(latest));
      db.prepare("INSERT INTO cards (botId, cardId, rev, state, body) VALUES ('alpha', 'older', 1, 'open', ?)").run(JSON.stringify(older));
    });
    const fe = new FakeFe("fe");
    await hub.attach(fe.receive).sub(A, null);
    const snap = fe.frames[0];
    if (snap?.t !== "snap") throw new Error("missing snap");
    expect(Buffer.byteLength(JSON.stringify(snap))).toBe(FRAME_LIMIT);
    expect(BotSnapView.parse(snap.view)).toMatchObject({ messages: [latest], cards: [], history: { hasMore: true, older: 1 } });
    expect(readHistory(store.db, { t: "history", req: "r1", stream: A, before: latest.id })?.messages).toEqual([older]);
    await hub.append(A, [added("alpha", "after")]);
    expect(fe.frames.at(-1)?.t).toBe("batch");
    expect(fe.violations).toEqual([]);
  });

  it("counts the separator at the history byte budget and keeps the first omitted line pageable", async () => {
    const { store, hub } = setup();
    await open(store, A);
    const first = message("old", "字\"\n".repeat(200));
    const second = message("new", "界\n".repeat(200));
    await hub.append(A, [added("alpha", first.id, first.text), added("alpha", second.id, second.text), added("alpha", "anchor")]);
    const request = { t: "history", req: "r1", stream: A, before: "anchor" } as const;
    const noSeparator = Buffer.byteLength(JSON.stringify(first)) + Buffer.byteLength(JSON.stringify(second));
    expect(readHistory(store.db, { ...request, bytes: noSeparator })).toMatchObject({ messages: [second], hasMore: true, older: 1 });
    expect(readHistory(store.db, { ...request, bytes: noSeparator + 1 })).toMatchObject({ messages: [first, second], hasMore: false, older: 0 });
    expect(readHistory(store.db, { ...request, before: second.id })?.messages).toEqual([first]);
  });

  it("caps the open card index before fitting settings and an exact-size live checkpoint", async () => {
    const { store } = setup();
    await open(store, A);
    await store.submit((db) => {
      db.prepare("INSERT INTO bots (botId, settings, liveTurnId, liveText, liveAt) VALUES ('alpha', ?, 'turn', '', 1)").run("null");
      const insert = db.prepare("INSERT INTO cards (botId, cardId, rev, state, body) VALUES ('alpha', ?, ?, 'open', 'null')");
      for (let rev = 0; rev < 500; rev++) insert.run(`card-${rev}`, rev);
    });
    const initial = readSnap(store.db, A)!.frame;
    const checkpoint = { turnId: "turn", text: "", at: 1 };
    const slack = FRAME_LIMIT - Buffer.byteLength(JSON.stringify(initial));
    checkpoint.text = "字".repeat(Math.floor(slack / 3)) + "a".repeat(slack % 3);
    const setMetadata = (settings: string, liveText: string) => store.submit((db) =>
      db.prepare("UPDATE bots SET settings = ?, liveText = ? WHERE botId = 'alpha'").run(settings, liveText));
    await setMetadata("null", checkpoint.text);
    const exact = readSnap(store.db, A)!.frame;
    expect(Buffer.byteLength(JSON.stringify(exact))).toBe(FRAME_LIMIT);
    expect(BotSnapView.parse(exact.view).bot?.live).toEqual(checkpoint);

    await setMetadata("null", checkpoint.text + "x");
    expect(BotSnapView.parse(readSnap(store.db, A)!.frame.view).bot?.live).toBeNull();
    await setMetadata(JSON.stringify({ note: "x".repeat(250_000) }), checkpoint.text);
    const view = BotSnapView.parse(readSnap(store.db, A)!.frame.view);
    expect(view.cards).toEqual(Array.from({ length: 500 }, (_, rev) => ({ cardId: `card-${rev}`, rev, state: "open", body: null })));
    expect(view.bot).toMatchObject({ settings: null, live: checkpoint });
    await store.submit((db) => db.prepare("INSERT INTO cards (botId, cardId, rev, state, body) VALUES ('alpha', 'overflow', 501, 'open', 'null')").run());
    const capped = readSnap(store.db, A)!.frame;
    expect(BotSnapView.parse(capped.view).cards).toEqual(view.cards);
    expect(Buffer.byteLength(JSON.stringify(capped))).toBe(FRAME_LIMIT);
    expect(encodeFrame(capped, "server", { local: true }).ok).toBe(true);
  });

  it("preserves a paging anchor at the message array limit", async () => {
    const { store } = setup();
    await open(store, A);
    await store.submit((db) => {
      const insert = db.prepare("INSERT INTO messages (botId, msgId, rev, seq, body) VALUES ('alpha', ?, ?, ?, ?)");
      for (let seq = 1; seq <= 2_001; seq++) {
        const id = `m${seq}`;
        insert.run(id, seq, seq, JSON.stringify(message(id, "")));
      }
    });
    const view = BotSnapView.parse(readSnap(store.db, A)!.frame.view);
    expect(view.messages).toHaveLength(2_000);
    expect(view.messages[0].id).toBe("m2");
    expect(view.history).toEqual({ hasMore: true, older: 1 });
    expect(readHistory(store.db, { t: "history", req: "r1", stream: A, before: "m2" })?.messages[0].id).toBe("m1");
  });

  it("a snap of a long chat fits one frame and says how many older lines wait", async () => {
    const { store, hub } = setup();
    await open(store, A);
    for (let i = 0; i < 12; i++) await hub.append(A, [added("alpha", `m${i}`, "w".repeat(60_000))]);
    const fe = new FakeFe("fe");
    await hub.attach(fe.receive).sub(A, null);
    const snap = fe.frames[0] as Extract<Message, { t: "snap" }>;
    expect(Buffer.byteLength(JSON.stringify(snap))).toBeLessThanOrEqual(256 * 1024);
    const view = BotSnapView.parse(snap.view);
    expect(view.messages.length).toBeGreaterThan(0);
    expect(view.messages.at(-1)!.id).toBe("m11");
    expect(view.history).toEqual({ hasMore: true, older: 12 - view.messages.length });
    const page = await Promise.resolve(hub.attach(() => {}).history({ t: "history", req: "r", stream: A, before: view.messages[0].id }))!;
    expect(page!.messages.at(-1)!.id).toBe(`m${11 - view.messages.length}`);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(256 * 1024);
    expect(fe.violations).toEqual([]);
  });
});

describe("on the real store (durable settings)", () => {
  it("appends, pushes and verifies with openServerStore", async () => {
    const dir = mkdtempSync(join(tmpdir(), "botling-log-real-"));
    const store = await openServerStore(dir);
    const hub = new LogHub(store);
    try {
      await store.submit((db) => ensureStream(db, A));
      const check = store.openReader();
      try { expect(readStream(check, A)!.owner).toBe(store.meta("serverId")); } finally { check.close(); }
      const fe = new FakeFe("fe");
      await hub.attach(fe.receive).sub(A, null);
      await hub.append(A, [added("alpha", "x1"), added("alpha", "x2")]);
      expect(fe.cursor(A)!.seq).toBe(2);
      const reader = store.openReader();
      try { expect(verifyStream(reader, A).ok).toBe(true); } finally { reader.close(); }
      expect(fe.violations).toEqual([]);
    } finally {
      hub.close();
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
