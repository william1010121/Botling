// R11: the satellite worker life cycle on the `peer:<primary>` stream (src/server/peer/stream.ts, workers.ts), over a
// real server.db (migration v22) with a fake worker adapter (the test drives each run's events and its end).
//
// - a run's events reach the stream in their normalized `WorkerEvent` form (text deltas joined, `process` left out), its
//   end as exactly one `peer.report`;
// - kill -9 of botlingd mid-run, then a start: exactly one `peer.interrupted`, no engine process started, the entry
//   waits unacked for the primary (also after a second start);
// - a cancel replayed twice stops once; a cancel by key before the primary knew the worker id stops it; a cancel of a
//   key not known yet keeps the later start from running (CS-11);
// - a `send` replayed with the same key starts one run (CS-11);
// - retention: unacked entries survive the cap and 14 days; the cap full of unacked entries refuses starts and sends;
//   acked ones are pruned oldest first (CS-14: only what the primary wrote durably);
// - the reader: `sub(null)` from the oldest kept entry, chained hashes, `reset` naming a foreign logId, a cursor past
//   the head retires the logId, an ack past what was sent prunes nothing (CS-12);
// - the largest event fits one entry and one batch frame (CS-10);
// - a peer session reads its own stream through the socket session; a changed peer.token refuses the `sub`.
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ContractError, PEER_ENTRY_BYTES, type PeerStartResult } from "../../src/contract";
import type { RunHandle, WorkerAdapter, WorkerEvent } from "../../src/core/worker-core";
import { decodeFrame, encodeFrame, FrameSplitter, GENESIS_HASH, packFrame, peerStreamId, type Entry, type Message, type MessageOf, type SessionKind } from "../../src/protocol";
import { verifyChain } from "../../src/server/log/chain";
import { peerTokenPath, setUpSatellite, type SatelliteConfig } from "../../src/server/peer/config";
import type { PeerCommandOf } from "../../src/server/peer/dispatch";
import { Satellite } from "../../src/server/peer/satellite";
import { LEFT_OUT } from "../../src/server/peer/entry-body";
import { PeerStream, readPeerStream, type PeerStreamHost } from "../../src/server/peer/stream";
import { SatelliteWorkers } from "../../src/server/peer/workers";
import { Session } from "../../src/server/session/session";
import { openServerStore, type Db, type ServerStore } from "../../src/server/store";

const PRIMARY = "srv-11111111-2222-3333-4444-555555555555";
const KEY = "ab".repeat(32);
const KEY2 = "cd".repeat(32);
const KEY3 = "ef".repeat(32);
const DAY = 24 * 60 * 60 * 1000;
const dirs: string[] = [];
const stores: ServerStore[] = [];
const sats: SatelliteWorkers[] = [];

afterEach(async () => {
  for (const workers of sats.splice(0)) await workers.close().catch(() => undefined);
  for (const store of stores.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fake engine: each run's handle is kept; the test emits its events and its end. */
class FakeEngine {
  readonly runs: Array<{ worker: string; run: number; words: string; handle: RunHandle }> = [];
  stops = 0;
  /** The old run's process group is still alive: `recover` is blocked until the test lets it go (CS-15). */
  held = false;
  recovers = 0;
  /** app_notify_owner as the adapter's tool call reaches it (the last adapter made). */
  notify: (id: string, args: Record<string, unknown>) => unknown = () => { throw new Error("no adapter yet"); };
  adapter(notify?: (id: string, args: Record<string, unknown>) => unknown): WorkerAdapter {
    if (notify) this.notify = notify;
    return {
      kind: "claude-process", engine: "claude", steersRunning: false,
      start: (_record, words, handle) => { this.runs.push({ worker: handle.workerId, run: handle.run, words, handle }); },
      stop: () => { this.stops += 1; return { cleaned: true }; },
      answer: () => undefined,
      recover: () => { this.recovers += 1; return this.held ? { state: "blocked", reason: "the old process group is still alive" } : { state: "clean" }; },
      close: async () => undefined,
    };
  }
  last(): RunHandle { return this.runs[this.runs.length - 1]!.handle; }
}

interface World {
  dataDir: string;
  work: string;
  store: ServerStore;
  config: SatelliteConfig;
  engine: FakeEngine;
  clock: { now: number };
  streamOptions: Partial<PeerStreamHost>;
  /** What every SatelliteWorkers of this world logged. */
  logs: string[];
  /** Runs once, after the `after`-th next store write of a SatelliteWorkers resolved (a state change during an await). */
  hook?: { after: number; run: () => Promise<void> };
  workers: SatelliteWorkers;
}

function workersOf(world: World, engine = world.engine): SatelliteWorkers {
  const submit = async <T>(command: (tx: Db) => T): Promise<T> => {
    const value = await world.store.submit((tx: Db) => command(tx));
    const hook = world.hook;
    if (hook && --hook.after === 0) { world.hook = undefined; await hook.run(); }
    return value;
  };
  const stream = new PeerStream({ submit, log: () => undefined, now: () => world.clock.now, ...world.streamOptions });
  const workers = new SatelliteWorkers({
    dataDir: world.dataDir, submit, engines: () => [{ engine: "claude", found: true, signedIn: true }],
    cores: { adapter: (_engine, options) => engine.adapter(options.notify) }, guarded: () => [world.dataDir], log: (line) => world.logs.push(line), now: () => world.clock.now, stream,
  });
  sats.push(workers);
  return workers;
}

async function setUp(streamOptions: Partial<PeerStreamHost> = {}): Promise<World> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "botling-peer-stream-")));
  dirs.push(root);
  const dataDir = join(root, "data");
  const work = join(root, "work");
  for (const dir of [dataDir, work]) mkdirSync(dir, { recursive: true });
  const store = await openServerStore(dataDir, { compaction: false });
  stores.push(store);
  const base = { dataDir, work, store, config: { version: 1, primary: PRIMARY, folders: [{ id: "work", label: "work", path: work }] } as SatelliteConfig, engine: new FakeEngine(), clock: { now: 1_000_000 }, streamOptions, logs: [] as string[] };
  const world = { ...base } as World;
  world.workers = workersOf(world);
  await world.workers.open(() => world.config);
  return world;
}

function startCmd(key = KEY): PeerCommandOf<"peer.worker.start"> {
  return {
    type: "peer.worker.start", key, folder: "work", engine: "claude", bypassPermissions: false, name: "Fix the build",
    instructions: "Run the tests and fix what fails.", botId: "bot-1", bot: "Botling", task: "task-1", run: 1,
  };
}
const start = (world: World, key = KEY): Promise<PeerStartResult> => world.workers.start(startCmd(key), () => world.config, PRIMARY);
const send = (world: World, worker: string, key = KEY2, run = 2) => world.workers.send({ type: "peer.worker.send", key, worker, run, message: "Now the docs." }, PRIMARY);
const cancel = (world: World, key = KEY) => world.workers.cancel({ type: "peer.worker.cancel", key });

function read<T>(world: World, query: (db: Db) => T): T {
  const reader = world.store.openReader();
  try { return query(reader); } finally { reader.close(); }
}

/** The stream's kept entries, in order: kind and body. */
function entries(world: World): Array<{ seq: number; kind: string; body: Record<string, unknown> }> {
  return read(world, (db) => db.prepare("SELECT seq, kind, body FROM peer_entries WHERE primaryId = ? ORDER BY seq").all(PRIMARY)
    .map((row) => ({ seq: Number(row.seq), kind: String(row.kind), body: JSON.parse(String(row.body)) as Record<string, unknown> })));
}

/** Settles the event loop until `ready` (the core's report path and the stream writes are promise chains). */
async function until(ready: () => boolean, what: string, world?: World): Promise<void> {
  for (let turn = 0; turn < 500; turn++) {
    if (world) await world.workers.settled();
    if (ready()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`never happened: ${what}`);
}

const end = (how: "normal" | "error" = "normal", finalText = "All green."): WorkerEvent => ({ type: "end", end: { how, finalText, error: null, detail: "" } });

async function refusal(promise: Promise<unknown>): Promise<ContractError> {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(ContractError);
  return error as ContractError;
}

describe("R11: a run's events and its end on the peer: stream", () => {
  it("events go in WorkerEvent form (deltas joined, process left out), the end as exactly one peer.report", async () => {
    const world = await setUp();
    const { worker } = await start(world);
    const handle = world.engine.last();
    handle.emit({ type: "process", pid: 4242 });
    handle.emit({ type: "textDelta", text: "Run" });
    handle.emit({ type: "textDelta", text: "ning tests" });
    handle.emit({ type: "toolUse", id: "t1", tool: "Bash", title: "npm test", detail: "", input: { command: "npm test" } });
    handle.emit(end());
    await until(() => entries(world).some((entry) => entry.kind === "peer.report"), "the report", world);
    const got = entries(world);
    const ref = { key: KEY, worker, run: 1 };
    expect(got.filter((entry) => entry.kind === "peer.event").map((entry) => entry.body)).toEqual([
      { ...ref, event: { type: "textDelta", text: "Running tests" } },
      { ...ref, event: { type: "toolUse", id: "t1", tool: "Bash", title: "npm test", detail: "", input: { command: "npm test" } } },
      { ...ref, event: { type: "end", end: { how: "normal", finalText: "All green.", error: null, detail: "" } } },
    ]);
    const reports = got.filter((entry) => entry.kind === "peer.report");
    expect(reports).toHaveLength(1);
    expect(reports[0]!.body).toMatchObject({ ...ref, outcome: "done" });
    expect(got.some((entry) => JSON.stringify(entry.body).includes("4242"))).toBe(false);
    expect((await world.workers.status({ type: "peer.worker.status", keys: [KEY] })).items[0]).toEqual({ key: KEY, worker, run: 1, state: "ended", outcome: "done" });
  });

  it("app_notify_owner during a run is taken as one peer.note (files are the satellite's paths); after the run it is refused", async () => {
    const world = await setUp();
    const { worker } = await start(world);
    expect(world.engine.notify(worker, { kind: "question", message: "Which branch?", files: ["/srv/work/plan.md"] })).toMatchObject({ delivered: true, to: "owner" });
    await until(() => entries(world).some((entry) => entry.kind === "peer.note"), "the note", world);
    const notes = entries(world).filter((entry) => entry.kind === "peer.note");
    expect(notes).toHaveLength(1);
    expect(notes[0]!.body).toMatchObject({ key: KEY, worker, run: 1, kind: "question", message: "Which branch?", files: ["/srv/work/plan.md"] });
    world.engine.last().emit(end());
    await until(() => entries(world).some((entry) => entry.kind === "peer.report"), "the report", world);
    expect(() => world.engine.notify(worker, { kind: "report", message: "late" })).toThrow(/not under way/);
  });

  it("the largest event fits one entry and one batch frame (CS-10): a 1 MiB tool result is cut, the cut is marked", async () => {
    const world = await setUp();
    await start(world);
    world.engine.last().emit({ type: "toolResult", id: "t1", output: "é\"\n".repeat(350_000), failed: false });
    await until(() => entries(world).length === 1, "the event", world);
    const stored = read(world, (db) => db.prepare("SELECT bytes FROM peer_entries WHERE primaryId = ?").get(PRIMARY)!);
    expect(Number(stored.bytes)).toBeLessThanOrEqual(PEER_ENTRY_BYTES);
    expect(Number(stored.bytes)).toBeGreaterThan(PEER_ENTRY_BYTES - 16 * 1024);
    expect(String((entries(world)[0]!.body.event as { output: string }).output)).toContain("[cut on the satellite");
    const sent: Message[] = [];
    const reader = world.workers.stream.attach(PRIMARY, (message) => { sent.push(message); return true; });
    await reader.subscribe(null);
    const batch = sent.find((message) => message.t === "batch")!;
    expect(encodeFrame(batch, "server", { local: false, peer: { primary: PRIMARY } }).ok).toBe(true);
    reader.close();
  });
});

describe("R11: an entry that cannot be written as it is", () => {
  it("goes in its smallest form (run named, text left out) and never takes the other writes of its transaction with it", async () => {
    const world = await setUp();
    const { worker } = await start(world);
    // Very many short strings: cutting the longest ones never brings it under one entry.
    world.engine.last().emit({ type: "toolUse", id: "t1", tool: "Bash", title: "x", detail: "", input: { list: Array.from({ length: 60_000 }, () => "abcd") } });
    world.engine.last().emit({ type: "textBreak" });
    await until(() => entries(world).length === 2, "both events", world);
    const [first, second] = entries(world);
    expect(first!.body).toEqual({ key: KEY, worker, run: 1, event: { type: "toolUse", leftOut: LEFT_OUT } });
    expect(second!.body).toEqual({ key: KEY, worker, run: 1, event: { type: "textBreak" } });
    expect(world.logs.some((line) => line.includes("written in its smallest form"))).toBe(true);
  });
});

describe("R11: kill -9 of botlingd mid-run, then a start", () => {
  it("writes exactly one peer.interrupted, starts no engine process, and the entry waits unacked (also after a second start)", async () => {
    const world = await setUp();
    const { worker } = await start(world);
    world.engine.last().emit({ type: "textDelta", text: "half" });
    world.engine.last().emit({ type: "toolUse", id: "t1", tool: "Bash", title: "x", detail: "", input: {} });
    await until(() => entries(world).length === 2, "the events before the crash", world);
    // The old process is gone without a close (kill -9): a new botlingd opens the same data folder.
    const engine = new FakeEngine();
    const second = workersOf(world, engine);
    await second.open(() => world.config);
    const third = workersOf(world, engine);
    await third.open(() => world.config);
    const interrupted = entries(world).filter((entry) => entry.kind === "peer.interrupted");
    expect(interrupted.map((entry) => entry.body)).toEqual([{ key: KEY, worker, run: 1, reason: "restart" }]);
    expect(engine.runs).toEqual([]);
    expect((await third.status({ type: "peer.worker.status", keys: [KEY] })).items[0]).toEqual({ key: KEY, worker, run: 1, state: "interrupted" });
    const row = read(world, (db) => readPeerStream(db, PRIMARY))!;
    expect(row.acked).toBe(0);
    expect(row.head).toBe(entries(world).length);
    // The old instance's run ending late writes nothing more: neither its end event nor a second last entry (the run
    // is settled; the data-dir lock keeps this from happening outside a test, the fence holds it anyway).
    const before = entries(world).length;
    world.engine.last().emit(end());
    await until(() => world.logs.filter((line) => line.includes("settled already")).length === 2, "the old run's end and report left out", world);
    expect(entries(world)).toHaveLength(before);
    expect(entries(world)[before - 1]!.kind).toBe("peer.interrupted");
  });
});

describe("R11: a follow-up after a restart waits for the old process group (CS-15)", () => {
  it("while the old run's group is alive a send answers busy and starts nothing; once it is gone the same key runs", async () => {
    const world = await setUp();
    const { worker } = await start(world);
    world.engine.last().emit({ type: "toolUse", id: "t1", tool: "Bash", title: "x", detail: "", input: {} });
    await until(() => entries(world).length === 1, "the event before the crash", world);
    // kill -9: the old `claude` group lives on (held); a new botlingd opens the same data folder.
    const engine = new FakeEngine();
    engine.held = true;
    const second = workersOf(world, engine);
    await second.open(() => world.config);
    const followUp = { type: "peer.worker.send" as const, key: KEY2, worker, run: 2, message: "Go on." };
    expect(await second.send(followUp, PRIMARY)).toEqual({ state: "busy" });
    expect(engine.recovers).toBeGreaterThan(0);
    expect(engine.runs).toEqual([]);
    expect((await second.status({ type: "peer.worker.status", keys: [KEY2] })).items[0]).toEqual({ key: KEY2, state: "unknown" });
    // The old group's exit is confirmed: the same key now starts the run.
    engine.held = false;
    expect(await second.send(followUp, PRIMARY)).toEqual({ state: "accepted" });
    expect(engine.runs.map((run) => [run.worker, run.run])).toEqual([[worker, 2]]);
  });
});

describe("R11: send and cancel by key (CS-11)", () => {
  it("a cancel replayed twice (at once and after) stops the worker once", async () => {
    const world = await setUp();
    const { worker } = await start(world);
    const answers = await Promise.all([cancel(world), cancel(world)]);
    expect(answers).toEqual([{ noted: true }, { noted: true }]);
    expect(await cancel(world)).toEqual({ noted: true });
    await until(() => entries(world).some((entry) => entry.kind === "peer.report"), "the cancelled report", world);
    expect(world.engine.stops).toBe(1);
    expect(entries(world).filter((entry) => entry.kind === "peer.report").map((entry) => entry.body.outcome)).toEqual(["cancelled"]);
    expect((await world.workers.status({ type: "peer.worker.status", keys: [KEY] })).items[0]).toEqual({ key: KEY, worker, run: 1, state: "ended", outcome: "cancelled" });
  });

  it("a cancel by key stops a worker whose id the primary never heard (its start answer was lost)", async () => {
    const world = await setUp();
    void start(world);
    expect(await cancel(world)).toEqual({ noted: true });
    expect(world.engine.runs).toHaveLength(1);
    expect(world.engine.stops).toBe(1);
  });

  it("a cancel of a key not known yet is kept: the start that comes later is refused and starts nothing", async () => {
    const world = await setUp();
    expect(await cancel(world)).toEqual({ noted: true });
    expect((await refusal(start(world))).code).toBe("cancelled");
    expect(world.engine.runs).toEqual([]);
    expect((await world.workers.status({ type: "peer.worker.status", keys: [KEY] })).items[0]).toEqual({ key: KEY, state: "unknown" });
  });

  it("a send replayed with the same key (at once and after) starts one run", async () => {
    const world = await setUp();
    const { worker } = await start(world);
    world.engine.last().emit(end());
    await until(() => entries(world).some((entry) => entry.kind === "peer.report"), "run 1 ended", world);
    const answers = await Promise.all([send(world, worker), send(world, worker)]);
    expect(answers).toEqual([{ state: "accepted" }, { state: "accepted" }]);
    expect(await send(world, worker)).toEqual({ state: "accepted" });
    expect(world.engine.runs.map((run) => run.run)).toEqual([1, 2]);
    expect(world.engine.runs[1]!.words).toContain("Now the docs.");
    world.engine.last().emit({ type: "textDelta", text: "docs" });
    world.engine.last().emit(end());
    await until(() => entries(world).filter((entry) => entry.kind === "peer.report").length === 2, "run 2 ended", world);
    expect(entries(world).filter((entry) => entry.kind === "peer.report").map((entry) => [entry.body.key, entry.body.run])).toEqual([[KEY, 1], [KEY2, 2]]);
    expect((await world.workers.status({ type: "peer.worker.status", keys: [KEY2] })).items[0]).toEqual({ key: KEY2, worker, run: 2, state: "ended", outcome: "done" });
  });

  it("a worker that starts a run during the send's await is found at work after it (CS-02): busy, no key kept", async () => {
    const world = await setUp();
    const { worker } = await start(world);
    world.engine.last().emit(end());
    await until(() => entries(world).some((entry) => entry.kind === "peer.report"), "run 1 ended", world);
    // The send's second write (its run row) resolves; meanwhile the worker starts a run of its own.
    const owners = Reflect.get(world.workers, "owners") as Map<string, { cores: Map<string, { message(args: object): Promise<unknown> }> }>;
    const core = [...[...owners.values()][0]!.cores.values()][0]!;
    world.hook = { after: 2, run: async () => { await core.message({ task_id: worker, message: "meanwhile" }); } };
    expect(await send(world, worker)).toEqual({ state: "busy" });
    expect(world.hook).toBeUndefined();
    expect(world.engine.runs.map((run) => run.words.includes("meanwhile"))).toEqual([false, true]);
    expect((await world.workers.status({ type: "peer.worker.status", keys: [KEY2] })).items[0]).toEqual({ key: KEY2, state: "unknown" });
  });

  it("a start key with no run row (admitted before v22, so before a restart) is interrupted, never unknown", async () => {
    const world = await setUp();
    const old = "0b1d2c3e-4f50-4a61-8b72-93a4b5c6d7e8";
    await world.store.submit((tx: Db) => {
      tx.prepare("INSERT INTO peer_workers (key, worker, owner, folder, task, run, bypass, admittedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(KEY3, old, "bot-1", "work", "task-1", 4, 0, 1);
    });
    expect((await world.workers.status({ type: "peer.worker.status", keys: [KEY3] })).items[0]).toEqual({ key: KEY3, worker: old, run: 4, state: "interrupted" });
  });

  it("a send to a worker at work answers busy and keeps no key (the same key may run later)", async () => {
    const world = await setUp();
    const { worker } = await start(world);
    expect(await send(world, worker)).toEqual({ state: "busy" });
    expect((await world.workers.status({ type: "peer.worker.status", keys: [KEY2] })).items[0]).toEqual({ key: KEY2, state: "unknown" });
    world.engine.last().emit(end());
    await until(() => entries(world).some((entry) => entry.kind === "peer.report"), "run 1 ended", world);
    expect(await send(world, worker)).toEqual({ state: "accepted" });
    expect(world.engine.runs).toHaveLength(2);
  });
});

describe("R11: retention, ack and the cap", () => {
  it("unacked entries survive the cap and 14 days; the full cap refuses starts and sends until the primary acks", async () => {
    const world = await setUp({ capBytes: 8 * 1024 });
    const { worker } = await start(world);
    for (let index = 0; index < 20; index++) world.engine.last().emit({ type: "toolUse", id: `t${index}`, tool: "Bash", title: "x".repeat(400), detail: "", input: {} });
    world.engine.last().emit(end());
    await until(() => entries(world).some((entry) => entry.kind === "peer.report"), "the report", world);
    const all = entries(world);
    expect(all.length).toBe(22);
    world.clock.now += 15 * DAY;
    // A start and a send are refused: the unacked entries alone fill the cap.
    expect((await refusal(start(world, KEY3))).code).toBe("conflict");
    expect((await refusal(send(world, worker))).code).toBe("conflict");
    // Still every entry, 15 days later and over the cap: nothing unacked is dropped.
    expect(entries(world).map((entry) => entry.seq)).toEqual(all.map((entry) => entry.seq));
    // The primary acks all but the last 2: the acked ones go (older than 14 days), the unacked stay.
    const sent: Message[] = [];
    const reader = world.workers.stream.attach(PRIMARY, (message) => { sent.push(message); return true; });
    await reader.subscribe(null);
    const logId = read(world, (db) => readPeerStream(db, PRIMARY))!.logId;
    await reader.ack({ logId, seq: 20 });
    expect(entries(world).map((entry) => entry.seq)).toEqual([21, 22]);
    expect(await start(world, KEY3)).toMatchObject({ created: true });
    reader.close();
  });

  it("acked entries are pruned oldest first when the stream is over its cap, even when young", async () => {
    const world = await setUp({ capBytes: 6 * 1024 });
    await start(world);
    for (let index = 0; index < 10; index++) world.engine.last().emit({ type: "toolUse", id: `t${index}`, tool: "Bash", title: "x".repeat(400), detail: "", input: {} });
    await until(() => entries(world).length === 10, "the events", world);
    const sent: Message[] = [];
    const reader = world.workers.stream.attach(PRIMARY, (message) => { sent.push(message); return true; });
    await reader.subscribe(null);
    const logId = read(world, (db) => readPeerStream(db, PRIMARY))!.logId;
    await reader.ack({ logId, seq: 10 });
    const kept = entries(world).map((entry) => entry.seq);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(10);
    expect(kept[kept.length - 1]).toBe(10);
    reader.close();
  });

  it("an ack past what was sent, or of another logId, prunes nothing (CS-12)", async () => {
    const world = await setUp({ capBytes: 1, pageEntries: 2 });
    await start(world);
    for (let index = 0; index < 5; index++) world.engine.last().emit({ type: "toolUse", id: `t${index}`, tool: "Bash", title: "x", detail: "", input: {} });
    await until(() => entries(world).length === 5, "the events", world);
    const sent: Message[] = [];
    const reader = world.workers.stream.attach(PRIMARY, (message) => { sent.push(message); return true; });
    await reader.subscribe(null);
    const logId = read(world, (db) => readPeerStream(db, PRIMARY))!.logId;
    expect(sent.filter((message) => message.t === "batch").map((message) => (message as MessageOf<"batch">).to)).toEqual([2]);
    await reader.ack({ logId, seq: 5 });
    await reader.ack({ logId: "otherLog0001", seq: 2 });
    expect(entries(world)).toHaveLength(5);
    expect(read(world, (db) => readPeerStream(db, PRIMARY))!.acked).toBe(0);
    await reader.ack({ logId, seq: 2 });
    expect(entries(world).map((entry) => entry.seq)).toEqual([3, 4, 5]);
    reader.close();
  });
});

describe("R11: the reader's contract with the primary's link (R09)", () => {
  async function withEntries(count: number): Promise<World> {
    const world = await setUp();
    await start(world);
    for (let index = 0; index < count; index++) world.engine.last().emit({ type: "toolUse", id: `t${index}`, tool: "Bash", title: "x", detail: "", input: {} });
    await until(() => entries(world).length === count, "the events", world);
    return world;
  }
  const batches = (sent: Message[]) => sent.filter((message): message is MessageOf<"batch"> => message.t === "batch");

  it("sub(null): batches from the oldest kept entry, chained by prevHash; a cursor continues after it", async () => {
    const world = await withEntries(4);
    const sent: Message[] = [];
    const reader = world.workers.stream.attach(PRIMARY, (message) => { sent.push(message); return true; });
    await reader.subscribe(null);
    const got = batches(sent);
    expect(got.map((batch) => [batch.from, batch.to, batch.stream])).toEqual([[1, 4, peerStreamId(PRIMARY)]]);
    expect(got[0]!.prevHash).toBe(GENESIS_HASH);
    expect(verifyChain(got[0]!.prevHash, got[0]!.entries as Entry[]).ok).toBe(true);
    sent.length = 0;
    world.engine.last().emit({ type: "textBreak" });
    await until(() => batches(sent).length === 1, "the pushed entry", world);
    expect(batches(sent)[0]!.from).toBe(5);
    expect(batches(sent)[0]!.prevHash).toBe(got[0]!.entries[3]!.hash);
    reader.close();
    const again: Message[] = [];
    const next = world.workers.stream.attach(PRIMARY, (message) => { again.push(message); return true; });
    await next.subscribe({ logId: got[0]!.logId, seq: 3 });
    expect(batches(again).map((batch) => [batch.from, batch.to])).toEqual([[4, 5]]);
    next.close();
  });

  it("an ack of a logId retired while it waited is not stored (checked again in its transaction, CS-02)", async () => {
    const world = await withEntries(3);
    const old = read(world, (db) => readPeerStream(db, PRIMARY))!.logId;
    const sent: Message[] = [];
    const reader = world.workers.stream.attach(PRIMARY, (message) => { sent.push(message); return true; });
    await reader.subscribe(null);
    expect(batches(sent).map((batch) => batch.to)).toEqual([3]);
    // Another session of the primary retires the logId (a cursor past the head); this reader still holds the old one.
    const other = world.workers.stream.attach(PRIMARY, () => true);
    await other.subscribe({ logId: old, seq: 9 });
    await reader.ack({ logId: old, seq: 3 });
    const row = read(world, (db) => readPeerStream(db, PRIMARY))!;
    expect(row.logId).not.toBe(old);
    expect(row.acked).toBe(0);
    expect(entries(world).map((entry) => entry.seq)).toEqual([1, 2, 3]);
    reader.close();
    other.close();
  });

  it("entries pruned under a reader (another session acked past it) retire the logId for real: the reset never names the current one", async () => {
    const world = await setUp({ capBytes: 1, pageEntries: 2 });
    await start(world);
    for (let index = 0; index < 5; index++) world.engine.last().emit({ type: "toolUse", id: `t${index}`, tool: "Bash", title: "x", detail: "", input: {} });
    await until(() => entries(world).length === 5, "the events", world);
    const old = read(world, (db) => readPeerStream(db, PRIMARY))!.logId;
    const sent: Message[] = [];
    const stale = world.workers.stream.attach(PRIMARY, (message) => { sent.push(message); return true; });
    await stale.subscribe(null);
    expect(batches(sent).map((batch) => batch.to)).toEqual([2]);
    const fresh = world.workers.stream.attach(PRIMARY, () => true);
    await fresh.subscribe(null);
    await fresh.ack({ logId: old, seq: 2 });
    await fresh.ack({ logId: old, seq: 4 });
    expect(read(world, (db) => readPeerStream(db, PRIMARY))!.tail).toBe(4);
    sent.length = 0;
    await stale.ack({ logId: old, seq: 2 });
    const reset = sent.find((message): message is MessageOf<"reset"> => message.t === "reset")!;
    const now = read(world, (db) => readPeerStream(db, PRIMARY))!;
    expect(reset.logId).toBe(now.logId);
    expect(now.logId).not.toBe(old);
    expect(reset.retired.map((entry) => entry.logId)).toContain(old);
    expect(reset.retired.map((entry) => entry.logId)).not.toContain(now.logId);
    stale.close();
    fresh.close();
  });

  it("a cursor of a logId this satellite does not have → reset naming it retired, nothing else until sub(null)", async () => {
    const world = await withEntries(2);
    const sent: Message[] = [];
    const reader = world.workers.stream.attach(PRIMARY, (message) => { sent.push(message); return true; });
    await reader.subscribe({ logId: "foreignLog01", seq: 7 });
    expect(sent).toHaveLength(1);
    const reset = sent[0] as MessageOf<"reset">;
    expect(reset.t).toBe("reset");
    expect(reset.retired).toContainEqual({ logId: "foreignLog01", keptSeq: 0 });
    expect(reset.logId).toBe(read(world, (db) => readPeerStream(db, PRIMARY))!.logId);
    reader.close();
  });

  it("a cursor past the head retires the logId: reset naming it, the kept entries chained again under the new one", async () => {
    const world = await withEntries(3);
    const old = read(world, (db) => readPeerStream(db, PRIMARY))!.logId;
    const sent: Message[] = [];
    const reader = world.workers.stream.attach(PRIMARY, (message) => { sent.push(message); return true; });
    await reader.subscribe({ logId: old, seq: 9 });
    const reset = sent[0] as MessageOf<"reset">;
    expect(reset).toMatchObject({ t: "reset", reason: "rewind" });
    expect(reset.retired).toContainEqual({ logId: old, keptSeq: 3 });
    expect(reset.logId).not.toBe(old);
    sent.length = 0;
    await reader.subscribe(null);
    const got = batches(sent);
    expect(got[0]!.logId).toBe(reset.logId);
    expect(got[0]!.entries.map((entry) => entry.seq)).toEqual([1, 2, 3]);
    expect(verifyChain(got[0]!.prevHash, got[0]!.entries as Entry[]).ok).toBe(true);
    reader.close();
  });
});

// ---------------------------------------------------------------------------------------------
// Through the socket session (session.ts `peerStreamFrame`)

class FakeSocket extends EventEmitter {
  destroyed = false;
  writableLength = 0;
  readonly writes: Uint8Array[] = [];
  write(bytes: Uint8Array): boolean { this.writes.push(bytes); this.emit("progress"); return true; }
  end(): void { /* the session closes itself */ }
  destroy(): void { this.destroyed = true; }
  frames(kind: SessionKind): Message[] {
    const splitter = new FrameSplitter();
    const out: Message[] = [];
    for (const chunk of this.writes) {
      const split = splitter.push(chunk);
      if (!split.ok) throw new Error(split.detail);
      for (const frame of split.frames) {
        const decoded = decodeFrame(frame, "server", kind);
        if (!decoded.ok) throw new Error(decoded.detail);
        out.push(decoded.message);
      }
    }
    return out;
  }
  feed(message: object): void { this.emit("data", Buffer.from(packFrame(JSON.stringify(message)))); }
}

describe("R11: a peer session reads its own peer: stream", () => {
  const PEER: SessionKind = { local: false, peer: { primary: PRIMARY } };

  async function peerSession(world: World) {
    const outDir = join(world.dataDir, "..", "out");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "version"), `4.0.0+${"a".repeat(64)}\n`);
    setUpSatellite(world.dataDir, { version: 1, primary: PRIMARY, folders: [{ id: "work", label: "work", path: world.work }] });
    const satellite = new Satellite({ dataDir: world.dataDir, outDir, log: () => undefined, workers: world.workers });
    const socket = new FakeSocket();
    const host = {
      serverId: "satellite-1", serverName: "Linux box", startedAt: 0, minFeVersion: "3.0.0", token: () => "l".repeat(64),
      hub: { attach: () => ({ close() {}, sub: async () => ({ ok: false, reason: "unknown stream" }), ack() {}, history: () => null }), reader: () => null },
      live: { subscribe: () => ({ close() {}, resync() {} }) }, shell: { attach() {}, detach() {}, answer() {} },
      nextFor: () => ({}), ensureBotStream: async () => false, log: () => undefined, satellite,
    };
    const session = new Session(socket as never, host as never, { helloTimeoutMs: 60_000, pingAfterMs: 60_000, deadAfterMs: 120_000 });
    const token = readFileSync(peerTokenPath(world.dataDir), "utf8").trim();
    socket.feed({ t: "hello", deviceId: PRIMARY, feVersion: "4.0.0", protocol: 1, originEpoch: "0123456789abcdef0123456789abcdef", cursors: {}, outbox: [], want: [peerStreamId(PRIMARY)], token, as: "peer" });
    await whenFrame(socket, PEER, (frame) => frame.t === "welcome");
    return { socket, session };
  }

  async function whenFrame(socket: FakeSocket, kind: SessionKind, match: (frame: Message) => boolean): Promise<Message> {
    for (let turn = 0; turn < 500; turn++) {
      const found = socket.frames(kind).find(match);
      if (found) return found;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    throw new Error("no such frame");
  }

  it("sub(null) gets the batch; its ack is stored", async () => {
    const world = await setUp();
    await start(world);
    world.engine.last().emit({ type: "toolUse", id: "t1", tool: "Bash", title: "x", detail: "", input: {} });
    await until(() => entries(world).length === 1, "the event", world);
    const { socket, session } = await peerSession(world);
    socket.feed({ t: "sub", stream: peerStreamId(PRIMARY), cursor: null });
    const batch = await whenFrame(socket, PEER, (frame) => frame.t === "batch") as MessageOf<"batch">;
    expect(batch.entries.map((entry) => entry.kind)).toEqual(["peer.event"]);
    socket.feed({ t: "ack", stream: peerStreamId(PRIMARY), cursor: { logId: batch.logId, seq: 1 } });
    await until(() => read(world, (db) => readPeerStream(db, PRIMARY))!.acked === 1, "the ack stored", world);
    session.close();
  });

  it("a sub after peer.token changed (setup ran again) is refused with bye{token}, nothing sent", async () => {
    // No entry yet: the refusal is the sub's own check, not a push's (below).
    const world = await setUp();
    const { socket } = await peerSession(world);
    writeFileSync(peerTokenPath(world.dataDir), `${"z".repeat(64)}\n`);
    socket.feed({ t: "sub", stream: peerStreamId(PRIMARY), cursor: null });
    const bye = await whenFrame(socket, PEER, (frame) => frame.t === "bye") as MessageOf<"bye">;
    expect(bye.reason).toBe("token");
    expect(socket.frames(PEER).some((frame) => frame.t === "batch")).toBe(false);
  });

  it("an entry pushed after peer.token changed is not sent: bye{token} (the token is checked again at every push)", async () => {
    const world = await setUp();
    await start(world);
    world.engine.last().emit({ type: "toolUse", id: "t1", tool: "Bash", title: "x", detail: "", input: {} });
    await until(() => entries(world).length === 1, "the event", world);
    const { socket } = await peerSession(world);
    socket.feed({ t: "sub", stream: peerStreamId(PRIMARY), cursor: null });
    await whenFrame(socket, PEER, (frame) => frame.t === "batch");
    writeFileSync(peerTokenPath(world.dataDir), `${"z".repeat(64)}\n`);
    world.engine.last().emit({ type: "toolUse", id: "t2", tool: "Bash", title: "y", detail: "", input: {} });
    const bye = await whenFrame(socket, PEER, (frame) => frame.t === "bye") as MessageOf<"bye">;
    expect(bye.reason).toBe("token");
    expect(entries(world)).toHaveLength(2);
    expect(socket.frames(PEER).filter((frame) => frame.t === "batch")).toHaveLength(1);
  });
});
