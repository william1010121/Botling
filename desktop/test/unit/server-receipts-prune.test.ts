import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Command } from "../../src/contract";
import { FeLink, MemoryFeStorage } from "../../src/fe-link";
import { RendererAdapter } from "../../src/main-v3/renderer-adapter";
import { Host } from "../../../Web/host/src/host";
import { isReadOnlyPluginCall } from "../../src/core/plugins/host-events";
import { decodeFrame, FrameSplitter, packFrame, type CmdBody, type Message, type SessionKind } from "../../src/protocol";
import { PluginHostClient } from "../../src/core/plugins/host-client";
import { ownTableStream, putRow } from "../../src/server/replica/tables";
import {
  deletePrunableReceiptsBatch, findReceipt, PRUNED_SLOT_DETAIL, pruneReceipts, readAckedFloor, readNext, SlotEngine,
  writeAckedFloor, type ApplyFn,
} from "../../src/server/slots";
import { SessionServer, type SessionHost } from "../../src/server/session";
import { Session } from "../../src/server/session/session";
import { LiveChannel } from "../../src/server/live";
import { ensureStream, LogHub } from "../../src/server/log";
import { IntentRuntime } from "../../src/server/intents";
import { ShellBridge } from "../../src/server/shell-bridge";
import { unixDial } from "../../src/fe-link/unix-dial";
import {
  LATEST_SCHEMA_VERSION, MIGRATIONS, openServerStore, pruneInBackground, schemaVersion, type Db,
} from "../../src/server/store";
import { activate as activateNote } from "../../builtin-plugins/botling.note/src/host";
import { EPOCH_A, FakeLog, memoryStore, react, slot } from "./server-slots-harness";
import { FakeClock, FakeServer, flush } from "./fe-link-harness";
import { FakeTurnEngine } from "../fixtures/fake-turn-engine";
import { TableFeeds } from "../../src/server/replica";

const dbs: Db[] = [];
const dirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeHarness(over: Partial<ConstructorParameters<typeof SlotEngine>[0]> = {}) {
  const { db, writer } = memoryStore();
  dbs.push(db);
  const log = new FakeLog();
  const applied: number[] = [];
  const apply: ApplyFn = ({ tx, slot: s, log: l }) => {
    l.appendEntry(tx, s.target, "test.intent", { n: s.n }, s);
    applied.push(s.n);
    return { result: { n: s.n, pad: "x".repeat(256) } };
  };
  const engine = new SlotEngine({ submit: (command) => writer.submit(command), log, apply, ...over });
  const send = (body: CmdBody, scope: "local" | "read" = "local") => engine.receive(body, { scope });
  return { db, writer, log, applied, engine, send };
}

const receiptCount = (db: Db) => Number(db.prepare("SELECT COUNT(*) AS c FROM receipts").get()!.c);

describe("receipts ackedFloor tracking and safe pruning (Part 2b)", () => {
  it("adds no schema step: existing queues prune nothing (L-036), and an App at schema 22 opens the file after pruning", async () => {
    const dir = mkdtempSync(join(tmpdir(), "botling-rcpt-v22-"));
    dirs.push(dir);
    const appAt22 = MIGRATIONS.filter((m) => m.version <= 22);
    const q = { origin: "desktop", originEpoch: EPOCH_A, target: "bot:b1" };
    const before22 = await openServerStore(dir, { migrations: appAt22, compaction: false });
    await before22.submit((tx) => {
      tx.prepare("INSERT INTO slots (origin, originEpoch, target, next) VALUES (?, ?, ?, ?)").run(q.origin, q.originEpoch, q.target, 151);
      const ins = tx.prepare("INSERT INTO receipts (origin, originEpoch, target, n, cmdHash, outcome, seq) VALUES (?, ?, ?, ?, ?, ?, ?)");
      for (let n = 1; n <= 150; n++) ins.run(q.origin, q.originEpoch, q.target, n, "h".repeat(64), JSON.stringify({ kind: "applied", result: { n } }), n);
    });
    await before22.close();

    const store = await openServerStore(dir, { migrations: appAt22, compaction: false });
    expect(store.migrated).toEqual([]);
    const prune = () => pruneReceipts({ submit: (cmd, label) => store.submit(cmd, label), keepRecent: 10, pause: async () => {} });
    expect((await prune()).deleted).toBe(0);
    const engine = new SlotEngine({ submit: (cmd) => store.submit(cmd), log: new FakeLog(), apply: () => ({ result: { ok: true } }) });
    await engine.receive(react(151, { floor: 151 }), { scope: "local" });
    // A stored floor that does not parse prunes nothing of its own.
    await store.submit((tx) => {
      const put = tx.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
      put.run("ackedFloor:not json", "500");
      put.run(`ackedFloor:${JSON.stringify(["desktop", EPOCH_A])}`, "500");
    });
    expect(await prune()).toMatchObject({ deleted: 140, queues: 1 });
    await store.close();

    const old = await openServerStore(dir, { migrations: appAt22, compaction: false });
    cleanups.push(() => old.close());
    const reader = old.openReader();
    cleanups.push(() => reader.close());
    expect(old.migrated).toEqual([]);
    expect(schemaVersion(reader)).toBe(22);
    expect(reader.prepare("SELECT name FROM pragma_table_info('slots')").all().map((row) => String(row.name))).toEqual(["origin", "originEpoch", "target", "next"]);
    expect(receiptCount(reader)).toBe(11); // 141..151
    expect(findReceipt(reader, slot(140))).toBeNull();
    expect(findReceipt(reader, slot(141))).not.toBeNull();
    expect(readAckedFloor(reader, q)).toBe(151);
  });

  it("only ever raises ackedFloor: a lower floor after a higher one keeps pruned slots from answering slot conflict", async () => {
    const h = makeHarness();
    for (let n = 1; n <= 80; n++) await h.send(react(n, { floor: n }));
    // The default margin: 64 receipts below the floor are kept, so 1..15 go.
    const report = await pruneReceipts({ submit: (cmd, label) => h.writer.submit(cmd, label), pause: async () => {} });
    expect(report.deleted).toBe(15);
    expect(receiptCount(h.db)).toBe(65);

    await h.send(react(81, { floor: 5 }));
    expect(readAckedFloor(h.db, slot(1))).toBe(80);
    expect(await h.send(react(10, { floor: 5 }))).toMatchObject({ message: { outcome: { kind: "refused", reason: "invalid", detail: PRUNED_SLOT_DETAIL } } });
    expect(h.applied).toHaveLength(81);
  });

  it("flushes once per command and writes the floor only when it rises (no extra fsync)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "botling-rcpt-flush-"));
    dirs.push(dir);
    const flushes: boolean[] = [];
    const store = await openServerStore(dir, { compaction: false, onBatch: (info) => { flushes.push(info.flushMs > 0); } });
    cleanups.push(() => store.close());
    const engine = new SlotEngine({ submit: (cmd) => store.submit(cmd), log: new FakeLog(), apply: () => ({ result: { ok: true } }) });
    const batchesOf = async (body: CmdBody) => {
      flushes.length = 0;
      await engine.receive(body, { scope: "local" });
      return [...flushes];
    };
    await batchesOf(react(1, { floor: 1 }));
    expect(await batchesOf(react(2, { floor: 2 }))).toEqual([true]); // receipt, next and floor: one flush
    expect(await batchesOf(react(2, { floor: 2 }))).toEqual([false]); // a re-send changes nothing
    expect(await batchesOf(react(1, { floor: 1 }))).toEqual([false]); // an older floor changes nothing
    expect(await batchesOf(react(4, { floor: 2 }))).toEqual([false]); // held: nothing is stored
  });

  it("never re-runs a pruned slot (even from a restored fe-link.sqlite) and answers late cancel cleanly without throwing", async () => {
    const h = makeHarness();
    for (let n = 1; n <= 80; n++) await h.send(react(n, { floor: n }));
    expect(readAckedFloor(h.db, slot(1))).toBe(80);
    expect(h.applied).toHaveLength(80);

    const report = await pruneReceipts({ submit: (cmd, label) => h.writer.submit(cmd, label), keepRecent: 10, pause: async () => {} });
    expect(report.deleted).toBe(69); // 1..69 deleted; 70..80 kept
    expect(receiptCount(h.db)).toBe(11);

    // Same hash replay of pruned slot 10 -> refused{invalid} (NOT slot conflict!), apply does NOT run.
    const replaySame = await h.send(react(10, { floor: 10 }));
    expect(replaySame).toMatchObject({
      status: "result",
      fresh: false,
      message: { outcome: { kind: "refused", reason: "invalid", detail: PRUNED_SLOT_DETAIL }, seq: null },
    });
    // Different hash on pruned slot 10 -> also refused{invalid} (NOT slot conflict!).
    const replayOther = await h.send(react(10, { floor: 10, emoji: "🎉" }));
    expect(replayOther).toMatchObject({
      status: "result",
      fresh: false,
      message: { outcome: { kind: "refused", reason: "invalid", detail: PRUNED_SLOT_DETAIL }, seq: null },
    });
    expect(h.applied).toHaveLength(80);

    // Kept slot 75 still returns exact duplicate on same hash and slot conflict on different hash.
    const keptDup = await h.send(react(75, { floor: 75 }));
    expect(keptDup).toMatchObject({ status: "result", fresh: false, message: { outcome: { kind: "applied", result: { n: 75 } } } });
    const keptConflict = await h.send(react(75, { floor: 75, emoji: "🎉" }));
    expect(keptConflict).toMatchObject({ status: "result", fresh: false, message: { outcome: { kind: "refused", reason: "slot conflict" } } });

    // Delayed cancel on pruned slot 10 returns too late cleanly (does not throw).
    const cancelled = await h.engine.cancel(slot(10));
    expect(cancelled).toMatchObject({
      status: "too late",
      message: { outcome: { kind: "refused", reason: "invalid", detail: PRUNED_SLOT_DETAIL }, seq: null },
    });
  });

  it("FeLink does not move or re-run a slot answered with pruned refusal (unlike slot conflict)", async () => {
    const server = new FakeServer();
    const clock = new FakeClock();
    const storage = new MemoryFeStorage();
    const link = await FeLink.open({
      storage, dial: server.dial, deviceId: "desktop", feVersion: "3.0.0", clock,
      newEpoch: () => EPOCH_A, local: true,
    });
    cleanups.push(() => link.stop());
    link.start();
    await flush();

    // Advance queue to n=80 and prune receipts 1..69 on server.
    for (let n = 1; n <= 80; n++) {
      await link.submit("bot:b1", { type: "chat.react", botId: "b1", messageId: `m${n}`, emoji: "👍", present: true });
      await flush();
    }
    const pruned = await pruneReceipts({
      submit: async (cmd) => { server.db.exec("BEGIN IMMEDIATE"); try { const v = cmd(server.db); server.db.exec("COMMIT"); return v; } catch (e) { server.db.exec("ROLLBACK"); throw e; } },
      keepRecent: 10,
      pause: async () => {},
    });
    expect(pruned.deleted).toBe(69);
    const appliedBefore = server.applied.length;

    // Simulate a restored old fe-link.sqlite that still has slot 5 unresolved under EPOCH_A.
    const restoredStorage = new MemoryFeStorage();
    await restoredStorage.write([
      { op: "epoch", epoch: EPOCH_A },
      { op: "counter", target: "bot:b1", next: 6 },
      {
        op: "put",
        item: {
          slot: { origin: "desktop", originEpoch: EPOCH_A, target: "bot:b1", n: 5 },
          cmd: { type: "chat.react", botId: "b1", messageId: "m5", emoji: "👍", present: true },
          createdAt: clock.now(),
          state: "waiting",
        },
      },
    ]);
    const restored = await FeLink.open({
      storage: restoredStorage, dial: server.dial, deviceId: "desktop", feVersion: "3.0.0", clock,
      newEpoch: () => "b".repeat(32), local: true,
    });
    cleanups.push(() => restored.stop());
    restored.start();
    await flush(50);

    // Slot 5 was answered refused{invalid}, marked "not sent", and NEVER moved to a new epoch or re-applied!
    expect(server.applied.length).toBe(appliedBefore);
    const item = restored.pending("bot:b1").find((p) => p.slot.n === 5);
    expect(item?.state).toBe("not sent");
    expect(item?.reason).toBe("invalid");
  });

  it("unauthorized, wrong-inc, foreign-server and conflicting commands never advance ackedFloor (CS-12)", async () => {
    const h = makeHarness();
    await h.send(react(1, { floor: 1 }));
    expect(readAckedFloor(h.db, slot(1))).toBe(1);

    // Wrong inc -> retry, ackedFloor stays 1
    await h.send(react(5, { floor: 5, inc: "inc-wrong000" }));
    expect(readAckedFloor(h.db, slot(1))).toBe(1);

    // Denied scope -> refused{scope}, ackedFloor stays 1
    await h.send(react(2, { floor: 2 }), "read");
    expect(readAckedFloor(h.db, slot(1))).toBe(1);
    expect(readNext(h.db, slot(1))).toBe(3);

    // Conflict on slot 1 -> ackedFloor stays 1
    await h.send(react(1, { floor: 1, emoji: "🎉" }));
    expect(readAckedFloor(h.db, slot(1))).toBe(1);

    // Cancelled slot with denied scope -> ackedFloor stays 1
    await h.engine.cancel(slot(3));
    await h.send(react(3, { floor: 3 }), "read");
    expect(readAckedFloor(h.db, slot(1))).toBe(1);

    // Valid local slot 4 with floor 4 -> ackedFloor advances to 4
    await h.send(react(4, { floor: 4 }), "local");
    expect(readAckedFloor(h.db, slot(1))).toBe(4);
  });

  it("keeps skip ranges that straddle cut and deletes skip ranges strictly below cut (L-037)", async () => {
    const h = makeHarness();
    // Skip 1..20 (strictly below cut=30), then apply 21..25, then skip 26..40 (straddles cut=30), then apply 41..50.
    await h.send(react(21, { floor: 21 }));
    for (let n = 22; n <= 25; n++) await h.send(react(n, { floor: n }));
    await h.send(react(41, { floor: 41 }));
    for (let n = 42; n <= 50; n++) await h.send(react(n, { floor: n }));
    expect(readAckedFloor(h.db, slot(1))).toBe(50);

    // cut = 50 - 20 = 30
    const report = await pruneReceipts({ submit: (cmd, label) => h.writer.submit(cmd, label), keepRecent: 20, pause: async () => {} });
    expect(report.deleted).toBe(6); // skip(1..20) + receipts 21..25 = 6 rows

    // Skip range 26..40 was NOT deleted because to=40 >= cut=30.
    const skipped35 = findReceipt(h.db, slot(35));
    expect(skipped35).toMatchObject({ skipped: true, outcome: { kind: "skipped" } });
    // Slot 10 (inside deleted skip 1..20) is pruned -> refused{invalid}, not re-run.
    expect(findReceipt(h.db, slot(10))).toBeNull();
    const res10 = await h.send(react(10, { floor: 10 }));
    expect(res10).toMatchObject({ status: "result", fresh: false, message: { outcome: { kind: "refused", reason: "invalid" } } });
  });

  it("respects byte budget, row budget and stop/resume, and never runs VACUUM or incremental_vacuum", async () => {
    const dir = mkdtempSync(join(tmpdir(), "botling-rcpt-batch-"));
    dirs.push(dir);
    const store = await openServerStore(dir, { compaction: false });
    cleanups.push(() => store.close());
    const q = { origin: "desktop", originEpoch: EPOCH_A, target: "srv:s1" };
    const big = JSON.stringify({ kind: "applied", result: { text: "A".repeat(80_000) } });
    await store.submit((tx) => {
      tx.prepare("INSERT INTO slots (origin, originEpoch, target, next) VALUES (?, ?, ?, ?)").run(q.origin, q.originEpoch, q.target, 16);
      writeAckedFloor(tx, q, 16);
      const ins = tx.prepare("INSERT INTO receipts (origin, originEpoch, target, n, cmdHash, outcome, seq) VALUES (?, ?, ?, ?, ?, ?, ?)");
      for (let n = 1; n <= 15; n++) ins.run(q.origin, q.originEpoch, q.target, n, "h".repeat(64), big, n);
    });

    // Direct batch check: 100 KB byte budget with 80 KB rows deletes 1 row per batch.
    const one = await store.submit((tx) => deletePrunableReceiptsBatch(tx, q, 11, { maxRows: 50, maxBytes: 100_000 }));
    expect(one).toMatchObject({ deleted: 1, more: true });

    // Stop after 2 batches and resume via pruneInBackground (recurring on small DB < 1 GiB).
    let batchesSeen = 0;
    const partial = await pruneInBackground({
      submit: (cmd, label) => {
        if (label === "prune:receipts") batchesSeen += 1;
        return store.submit(cmd, label);
      },
      recurring: true,
      receiptKeepRecent: 5,
      receiptBatchRows: 50,
      receiptBatchBytes: 100_000,
      pause: async () => {},
      stopped: () => batchesSeen >= 2,
    });
    expect(partial.skipped).toBe("small");
    expect(partial.receipts?.deleted).toBe(2);
    expect(partial.receipts?.stopped).toBe(true);

    // Resume to completion.
    const resumed = await pruneInBackground({
      submit: (cmd, label) => store.submit(cmd, label),
      recurring: true,
      receiptKeepRecent: 5,
      receiptBatchRows: 50,
      receiptBatchBytes: 100_000,
      pause: async () => {},
    });
    expect(resumed.receipts?.deleted).toBe(7); // remaining of 1..10
    expect(resumed.receipts?.stopped).toBe(false);
    const reader = store.openReader();
    cleanups.push(() => reader.close());
    expect(receiptCount(reader)).toBe(5); // 11..15 kept
    // Pages were freed to freelist, not shrunk/vacuumed.
    expect(Number(reader.pragma("freelist_count"))).toBeGreaterThan(0);
  });
});

describe("read-only plugin calls leave no stored receipt or log entry (Part 2a)", () => {
  it("Web/host tracks { readOnly: true } on ui.expose and clears it on dispose", async () => {
    const notices: Array<{ method?: string; params?: Record<string, unknown> }> = [];
    let disposeRead: (() => void) | null = null;
    const host = new Host(
      (msg) => { notices.push(msg as { method?: string; params?: Record<string, unknown> }); },
      async () => ({
        activate(api) {
          disposeRead = api.ui.expose("read", () => ({ ok: true }), { readOnly: true });
          api.ui.expose("write", () => ({ ok: true }));
        },
      }),
    );
    const dir = mkdtempSync(join(tmpdir(), "botling-host-ro-"));
    dirs.push(dir);
    await host.sync([{ name: "p.test", version: "1.0.0", main: join(dir, "main.js"), fingerprint: "fp1", settings: {}, storageDir: dir }]);
    const reg = notices.filter((n) => n.method === "registered").at(-1)?.params;
    expect(reg?.exposed).toEqual({ "p.test": ["read", "write"] });
    expect(reg?.readOnlyExposed).toEqual({ "p.test": ["read"] });

    // Disposing removes from both exposed and readOnlyExposed.
    disposeRead!();
    await new Promise((r) => setImmediate(r));
    const after = notices.filter((n) => n.method === "registered").at(-1)?.params;
    expect(after?.readOnlyExposed).toEqual({ "p.test": [] });
  });

  it("isReadOnlyPluginCall fails closed when plugin is disabled, failed, heldBack, or not readOnly", () => {
    let hostRunning = true;
    const client = {
      isReadOnlyExposed: (p: string, m: string) => hostRunning && p === "p.ro" && m === "read",
    };

    let state = { enabled: true, failure: null as string | null, web: "web.js" as string | undefined, held: false };
    const plugins = {
      registry: { plugin: (n: string) => (n === "p.ro" ? { enabled: state.enabled, failure: state.failure, manifest: { ccb: { web: state.web } } } : undefined) },
      heldBack: { has: () => state.held },
      hostFor: () => client,
    };
    expect(isReadOnlyPluginCall(plugins as never, "p.ro", "read")).toBe(true);
    expect(isReadOnlyPluginCall(plugins as never, "p.ro", "write")).toBe(false);
    state.held = true;
    expect(isReadOnlyPluginCall(plugins as never, "p.ro", "read")).toBe(false);
    state.held = false;
    state.enabled = false;
    expect(isReadOnlyPluginCall(plugins as never, "p.ro", "read")).toBe(false);
    state.enabled = true;
    state.failure = "boom";
    expect(isReadOnlyPluginCall(plugins as never, "p.ro", "read")).toBe(false);
    state.failure = null;
    hostRunning = false;
    expect(isReadOnlyPluginCall(plugins as never, "p.ro", "read")).toBe(false);
    hostRunning = true;
    state.web = undefined;
    expect(isReadOnlyPluginCall(plugins as never, "p.ro", "read")).toBe(false);
  });

  it("a host that ended declares nothing read-only any more", () => {
    const client = {
      exposed: new Map(), readOnlyExposed: new Map([["p.ro", new Set(["read"])]]), events: new Set(), loaded: new Set(),
    } as unknown as PluginHostClient;
    const readOnly = () => PluginHostClient.prototype.isReadOnlyExposed.call(client, "p.ro", "read");
    expect(readOnly()).toBe(true);
    (PluginHostClient.prototype as unknown as { clearRegistration(this: PluginHostClient): void }).clearRegistration.call(client);
    expect(readOnly()).toBe(false);
  });

  it("only this machine's own client of a primary is told pluginReadReq and may ask a read-only call as a req", async () => {
    const call: Command = { type: "plugins.call", name: "botling.note", method: "read", params: {}, from: "frame" };
    const open = async (satellite: object | null) => {
      const writes: Uint8Array[] = [];
      const socket = Object.assign(new EventEmitter(), {
        destroyed: false, writableLength: 0, write: (bytes: Uint8Array) => { writes.push(bytes); return true; }, end() {}, destroy() {},
      });
      const host = {
        serverId: "s1", serverName: "test", startedAt: 0, minFeVersion: "3.0.0", token: () => "t".repeat(64), satellite,
        hub: { attach: () => ({ close() {} }), reader: () => null }, live: { subscribe: () => ({ close() {} }) },
        engine: { isReadOnlyPluginCall: () => true }, shell: { attach() {}, detach() {} },
        nextFor: () => ({}), ensureBotStream: async () => false, log: () => {},
      } as unknown as SessionHost;
      const session = new Session(socket as never, host, { helloTimeoutMs: 60_000, pingAfterMs: 60_000, deadAfterMs: 120_000 });
      cleanups.push(() => { socket.emit("close"); });
      socket.emit("data", Buffer.from(packFrame(JSON.stringify({
        t: "hello", deviceId: "botlingd-cli", feVersion: "4.0.0", protocol: 1, originEpoch: EPOCH_A, cursors: {}, outbox: [], want: [], token: "t".repeat(64),
      }))));
      const welcome = () => {
        const splitter = new FrameSplitter();
        for (const chunk of writes) {
          const split = splitter.push(chunk);
          if (!split.ok) throw new Error(split.detail);
          for (const frame of split.frames) {
            const decoded = decodeFrame(frame, "server", { local: true });
            if (decoded.ok && decoded.message.t === "welcome") return decoded.message;
          }
        }
        throw new Error("no welcome");
      };
      const inner = session as unknown as { kind: SessionKind; reqRefusal(cmd: Command): { code: string } | null };
      await vi.waitFor(welcome);
      return { session, inner, welcome };
    };

    const own = await open(null);
    expect(own.welcome().views?.pluginReadReq).toBe(1);
    expect(own.inner.reqRefusal(call)).toBeNull();

    const satellite = await open({});
    expect(satellite.welcome().views?.pluginReadReq).toBeUndefined();
    expect(satellite.inner.reqRefusal(call)).toMatchObject({ code: "bad_request" });

    // A session that is not local, and a peer session: refused, and a welcome to a peer does not name the ability.
    const welcome = own.welcome();
    own.inner.kind = { local: false } as unknown as SessionKind;
    expect(own.inner.reqRefusal(call)).toMatchObject({ code: "bad_request" });
    own.inner.kind = { local: false, peer: { primary: "p1" } };
    expect(own.inner.reqRefusal(call)).toMatchObject({ code: "forbidden" });
    const sent: unknown[] = [];
    const base = Object.getPrototypeOf(Session.prototype) as { send(message: Message): boolean };
    const spy = vi.spyOn(base, "send").mockImplementation((message) => { sent.push(message); return true; });
    own.session.send({ ...welcome, views: {} });
    spy.mockRestore();
    expect(sent).toEqual([expect.objectContaining({ views: {} })]);
  });

  it("a refused req keeps a method on cmd for a short while only (a plugin host still loading refuses once)", async () => {
    const server = new FakeServer();
    server.views = { pluginReadReq: 1 };
    let loading = true;
    let asked = 0;
    server.onMessage = (msg) => {
      if (msg.t !== "req" || msg.cmd.type !== "plugins.call") return;
      asked += 1;
      server.send(loading
        ? { t: "res", req: msg.req, ok: false, error: { code: "bad_request", message: "plugins.call changes state: send it as a cmd, not a req." } }
        : { t: "res", req: msg.req, ok: true, result: { result: "read" } });
    };
    const link = await FeLink.open({
      storage: new MemoryFeStorage(), dial: server.dial, deviceId: "desktop", feVersion: "3.0.0", clock: new FakeClock(),
      newEpoch: () => EPOCH_A, local: true,
    });
    // The adapter's own clock, so advancing it moves no link timer.
    const clock = new FakeClock();
    const adapter = new RendererAdapter({ link, clock, emit: () => {} });
    cleanups.push(async () => { adapter.stop(); await link.stop(); });
    adapter.start();
    link.start();
    await flush();
    const read = () => adapter.request({ type: "plugins.call", name: "botling.note", method: "read", params: {}, from: "frame" });

    await read();
    loading = false;
    await read();
    expect([asked, server.copies.length]).toEqual([1, 2]);
    clock.advance(10_001);
    expect(await read()).toEqual({ ok: true, result: { result: "read" } });
    await read();
    expect([asked, server.copies.length]).toEqual([3, 2]);
  });

  it("end-to-end Session + FeLink + RendererAdapter: readOnly plugins.call uses req (0 receipts/entries), mutating falls back to cmd once, spoofed via never uses req", async () => {
    const dir = mkdtempSync(join("/tmp", "bl-ro-"));
    dirs.push(dir);
    const store = await openServerStore(dir, { compaction: false });
    cleanups.push(() => store.close());
    const hub = new LogHub(store, { serverStreams: true });
    cleanups.push(() => hub.close());
    const live = new LiveChannel({});
    cleanups.push(() => live.close());

    const calls: Array<{ name: string; method: string }> = [];
    class ReadOnlyFakeTurnEngine extends FakeTurnEngine {
      isReadOnlyPluginCall = (_name: string, method: string) => method === "read";
    }
    const engine = new ReadOnlyFakeTurnEngine();
    const baseRun = engine.run.bind(engine);
    engine.run = async (cmd: Command) => {
      if (cmd.type === "plugins.call") {
        calls.push({ name: cmd.name, method: cmd.method });
        if (cmd.method === "read") return { result: { text: "N".repeat(320_000), mtime: 42 } };
        return { result: { saved: true, mtime: 43 } };
      }
      return baseRun(cmd);
    };

    const serverId = "testserver01";
    const HASH = "sha256:" + "11".repeat(32);
    const noteRow = {
      codeHash: HASH,
      manifest: { tier: "write", reads: [], requests: [], owns: ["note"], provides: [], requires: [], uses: [], clients: [], needsShell: [] },
      author: "builtin",
      grants: { [HASH]: { tier: "write", reads: [], requests: [], grantedBy: "builtin", at: 1 } },
    };
    await store.submit((tx) => {
      tx.prepare("INSERT INTO meta (key, value) VALUES ('serverId', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(serverId);
      ensureStream(tx, `srv:${serverId}`);
      putRow(tx, ownTableStream(tx), "plugin:botling.note", noteRow);
      putRow(tx, ownTableStream(tx), "plugin:other.plugin", noteRow);
    });

    const runtime = new IntentRuntime({ store, engine, hub, live });
    cleanups.push(() => runtime.close());
    await runtime.start();

    const token = "t".repeat(32);
    const socketPath = join(dir, "d.sock");
    const shell = new ShellBridge({ appDataDir: null, pid: process.pid, bundle: null, serverDataDir: dir, stopServer: () => {} });
    cleanups.push(() => shell.close());
    const feeds = new TableFeeds({ reader: () => hub.reader(), ownStream: `srv:${serverId}` as `srv:${string}` });
    feeds.start();
    cleanups.push(() => feeds.close());
    const host: SessionHost = {
      serverId, serverName: "test", startedAt: Date.now(), minFeVersion: "3.0.0",
      token: () => token, hub, live, runtime, engine, content: null, shell,
      nextFor: () => ({}), ensureBotStream: async () => false, log: () => {},
      tables: { isOwnTable: (s) => s === feeds.ownStream, subscribe: (s, c, sink) => feeds.subscribe(s, c, sink) },
    };
    const server = new SessionServer(socketPath, host);
    cleanups.push(() => server.close());
    await server.listen();

    const clock = new FakeClock();
    const link = await FeLink.open({
      storage: new MemoryFeStorage(), dial: unixDial({ path: socketPath }), deviceId: "desktop",
      feVersion: "3.0.0", clock, token, local: true,
    });
    const adapter = new RendererAdapter({ link, clock, emit: () => {} });
    cleanups.push(async () => { adapter.stop(); await link.close(); });
    adapter.start();
    link.start();
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("timed out waiting for attach")), 5_000);
      const off = link.on((e) => { if (e.type === "attached" && e.attached) { clearTimeout(deadline); off(); resolve(); } });
      if (link.attached) { clearTimeout(deadline); off(); resolve(); }
    });
    // Wait for srv: plugin: rows to arrive in link.table(serverId) so via attribution can resolve.
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("timed out waiting for own plugin rows")), 5_000);
      const ready = () => link.table(serverId)?.rows.has("plugin:botling.note") === true;
      if (ready()) { clearTimeout(deadline); resolve(); return; }
      const off = link.on(() => { if (ready()) { clearTimeout(deadline); off(); resolve(); } });
    });
    const reader = store.openReader();
    cleanups.push(() => reader.close());
    expect(link.views?.pluginReadReq).toBe(1);

    // 1. Read-only plugins.call with via (320 KB payload, over one frame -> streamed via res.part): 0 receipts, 0 cmd.applied, 0 slot_results!
    const readAns = await adapter.request({ type: "plugins.call", name: "botling.note", method: "read", params: { botId: "b1" }, from: "frame" }, { plugin: "botling.note" });
    expect(readAns.ok).toBe(true);
    expect((readAns as { ok: true; result: { result: { text: string; mtime: number } } }).result.result.text.length).toBe(320_000);
    expect(receiptCount(reader)).toBe(0);
    expect(Number(reader.prepare("SELECT COUNT(*) AS c FROM slot_results").get()!.c)).toBe(0);
    expect(Number(reader.prepare("SELECT COUNT(*) AS c FROM entries WHERE kind = 'cmd.applied'").get()!.c)).toBe(0);

    // 2. Mutating plugins.call: req refused without running handler -> falls back to cmd -> runs ONCE, stores 1 receipt.
    const writeAns = await adapter.request({ type: "plugins.call", name: "botling.note", method: "write", params: { botId: "b1", text: "hi" }, from: "frame" });
    expect(writeAns).toEqual({ ok: true, result: { result: { saved: true, mtime: 43 } } });
    expect(calls.filter((c) => c.method === "write")).toHaveLength(1);
    expect(receiptCount(reader)).toBe(1);

    // 3. Second mutating call uses cached "cmd" mode directly, runs once.
    const writeAns2 = await adapter.request({ type: "plugins.call", name: "botling.note", method: "write", params: { botId: "b1", text: "hi2" }, from: "frame" });
    expect(writeAns2).toEqual({ ok: true, result: { result: { saved: true, mtime: 43 } } });
    expect(calls.filter((c) => c.method === "write")).toHaveLength(2);
    expect(receiptCount(reader)).toBe(2);

    // 4. Spoofed via (other.plugin calling botling.note.read): MUST NOT bypass via/grant check via req.
    const spoofed = await adapter.request(
      { type: "plugins.call", name: "botling.note", method: "read", params: { botId: "b1" }, from: "frame" },
      { plugin: "other.plugin" },
    );
    expect(spoofed.ok).toBe(false);
    expect(calls.filter((c) => c.method === "read")).toHaveLength(1); // still only the 1 legitimate read

    // 5. A via with no plugin row here cannot be attributed: never a req (which carries no via).
    const rowless = await adapter.request(
      { type: "plugins.call", name: "ghost.plugin", method: "read", params: { botId: "b1" }, from: "frame" },
      { plugin: "ghost.plugin" },
    );
    expect(rowless.ok).toBe(false);
    expect(calls.filter((c) => c.method === "read")).toHaveLength(1);
  });

  it("older server without welcome.views.pluginReadReq sends plugins.call straight to cmd without probing req (CS-25)", async () => {
    const server = new FakeServer();
    const clock = new FakeClock();
    const reqs: Message[] = [];
    server.onMessage = (msg) => { if (msg.t === "req") reqs.push(msg); };
    const link = await FeLink.open({
      storage: new MemoryFeStorage(), dial: server.dial, deviceId: "desktop", feVersion: "3.0.0", clock,
      newEpoch: () => EPOCH_A, local: true,
    });
    const adapter = new RendererAdapter({ link, clock, emit: () => {} });
    cleanups.push(async () => { adapter.stop(); await link.stop(); });
    adapter.start();
    link.start();
    await flush();
    expect(link.views?.pluginReadReq).toBeUndefined();

    await adapter.request({ type: "plugins.call", name: "botling.note", method: "read", params: { botId: "b1" }, from: "frame" });
    expect(reqs.filter((m) => m.t === "req" && m.cmd.type === "plugins.call")).toHaveLength(0);
    expect(server.copies.map((c) => c.cmd.type)).toEqual(["plugins.call"]);
  });

  it("botling.note read declares readOnly and honors sinceMtime (CS-19: returns unchanged when mtime matches, full text when changed or initial)", async () => {
    const methods = new Map<string, { fn: (p: unknown) => unknown; readOnly: boolean }>();
    let current = { text: "v1".repeat(5_000), mtime: 100 };
    const api = {
      subscriptions: [] as unknown[],
      notes: { read: async () => ({ path: "/p/.bot/note.md", ...current }) },
      ui: {
        expose: (method: string, fn: (p: unknown) => unknown, opts?: { readOnly?: boolean }) => {
          methods.set(method, { fn, readOnly: opts?.readOnly === true });
          return () => {};
        },
        emit() {},
      },
      events: { on: () => () => {} },
      storage: { get: () => null, set() {} },
    };
    activateNote(api as never);

    expect(methods.get("read")?.readOnly).toBe(true);
    expect(methods.get("write")?.readOnly).toBe(false);

    // 1. Initial load always returns full text even if sinceMtime matches.
    const init = await methods.get("read")!.fn({ botId: "b1", initial: true, sinceMtime: 100 }) as Record<string, unknown>;
    expect(init.text).toBe(current.text);
    expect(init.mtime).toBe(100);
    expect(init.unchanged).toBeUndefined();

    // 2. Poll with matching sinceMtime returns tiny unchanged payload with no text.
    const unchanged = await methods.get("read")!.fn({ botId: "b1", initial: false, sinceMtime: 100 }) as Record<string, unknown>;
    expect(unchanged).toEqual({ unchanged: true, mtime: 100 });
    expect(Buffer.byteLength(JSON.stringify(unchanged))).toBeLessThan(64);

    // 3. After disk edit changes mtime, poll returns full new text.
    current = { text: "updated content", mtime: 200 };
    const changed = await methods.get("read")!.fn({ botId: "b1", initial: false, sinceMtime: 100 }) as Record<string, unknown>;
    expect(changed).toEqual({ text: "updated content", mtime: 200 });
  });
});
