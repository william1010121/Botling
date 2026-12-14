// R12 · Primary routing: a satellite worker is one more adapter of the shared WorkerCore. These drive the real core
// with the real `SatelliteWorkerAdapter` and a fake `SatelliteWorkersHost` whose link answers each peer command when the
// test says so, and read only what the head sees (its reports), the worker ledger and the commands sent.
import { describe, expect, it, vi } from "vitest";
import type { HeadItem } from "../../src/core/agent/codex";
import {
  HEAD_HANDOFF, WorkerCore,
  type CoordinatorPort, type HandoffArgs, type WorkerNote, type RunHandle, type WorkerAdapter, type WorkerLedgerRecord, type WorkerReport, type WorkerStore,
} from "../../src/core/worker-core";
import { peerRunKey, SatelliteWorkerAdapter, type SatelliteState, type SatelliteWorkersHost } from "../../src/core/worker-core/satellite";
import { SatelliteRouting } from "../../src/server/satellites/routing";

const SERVER = "srv-primary";
const BOT = "bot_main";
const SAT = "sat1";
const PLACE = "box/repo";

class MemoryStore implements WorkerStore {
  constructor(public records: WorkerLedgerRecord[] = []) {}
  load() { return structuredClone(this.records); }
  save(records: readonly WorkerLedgerRecord[]) { this.records = structuredClone([...records]); }
  get(id: string) { return this.records.find((r) => r.id === id)!; }
}

class FakePort implements CoordinatorPort {
  delivered: { report: WorkerReport; text: string }[] = [];
  readonly ack = "none" as const;
  deliver(report: WorkerReport, text: string) { this.delivered.push({ report, text }); return "taken" as const; }
}

/** The bot's own local engine (the member's first adapter); never started here. */
class LocalAdapter implements WorkerAdapter {
  readonly kind = "claude-process" as const;
  readonly engine = "claude" as const;
  readonly steersRunning = true;
  started = 0;
  start(_r: Readonly<WorkerLedgerRecord>, _w: string, _h: RunHandle) { this.started += 1; }
  stop() { return { cleaned: true }; }
  answer() {}
  recover() { return { state: "clean" as const }; }
  async close() {}
}

interface Sent { cmd: Record<string, any>; resolve(value: unknown): void; reject(error: unknown): void }

class FakeHost implements SatelliteWorkersHost {
  on = true;
  states = new Map<string, SatelliteState>([[SAT, "live"]]);
  engines: string[] = ["claude"];
  setup: string | undefined;
  sent: Sent[] = [];
  logs: string[] = [];
  /** When set, each command is answered at once with this (else the test answers `sent[i]`). */
  auto?: (cmd: Record<string, any>) => unknown;
  serverId() { return SERVER; }
  bot() { return { id: BOT, name: "Main" }; }
  bypassPermissions() { return true; }
  enabled() { return this.on; }
  place(host: string) { return host === PLACE ? { satelliteId: SAT, folder: "repo", engines: this.engines } : { error: `No place named ${host}.` }; }
  state(id: string) { return this.states.get(id) ?? "gone"; }
  setupRefusal() { return this.setup; }
  request<T>(_id: string, cmd: unknown): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const entry = { cmd: cmd as Record<string, any>, resolve: resolve as (v: unknown) => void, reject };
      this.sent.push(entry);
      if (this.auto) resolve(this.auto(entry.cmd) as T);
    });
  }
  log(line: string) { this.logs.push(line); }
  of(type: string) { return this.sent.filter((s) => s.cmd.type === type); }
}

let n = 0;
function setup(over: { host?: FakeHost; store?: MemoryStore; satellites?: boolean } = {}) {
  const host = over.host ?? new FakeHost();
  const store = over.store ?? new MemoryStore();
  const port = new FakePort();
  const items: HeadItem[] = [];
  const notes: { note: WorkerNote; text: string }[] = [];
  const satellite = new SatelliteWorkerAdapter("claude", host);
  const local = new LocalAdapter();
  const core = new WorkerCore({
    store, port, sink: { item: (item) => items.push(item) }, adapters: over.satellites === false ? [local] : [local, satellite],
    ownerSessionId: () => "coord", log: () => undefined, now: () => 1000, note: (note, text) => { notes.push({ note, text }); return true; },
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
  });
  satellite.bind(core);
  const routing = new SatelliteRouting();
  routing.add(satellite);
  return { host, store, port, items, notes, satellite, local, core, routing };
}

/** The head's own app_handoff (claude-workers.ts `tool`): route, then handoff, marked as the head's. */
function headHandoff(core: WorkerCore, args: HandoffArgs) {
  const route = core.route({ ...args, [HEAD_HANDOFF]: true });
  return core.handoff(route.kind, route.args);
}

const entry = (kind: string, body: Record<string, unknown>) => ({ kind, body });
const runRef = (key: string, worker = "w1", run = 1) => ({ key, worker, run });
const keyOf = (taskId: string, run = 1) => peerRunKey(SERVER, BOT, taskId, run);

describe("start: the key on the ledger before the start is sent (CS-11)", () => {
  it("writes the run's key, sends one start with the bot's id, and the report reaches the head", async () => {
    const { core, host, store, port, routing } = setup();
    let ledgerAtSend: WorkerLedgerRecord | undefined;
    host.auto = (cmd) => {
      if (cmd.type === "peer.worker.start") { ledgerAtSend = structuredClone(store.records[0]); return { worker: "w1", created: true }; }
      return undefined;
    };
    const { task_id } = await headHandoff(core, { instructions: "Build it.", name: "Builder", host: PLACE });
    await vi.waitFor(() => expect(host.of("peer.worker.start")).toHaveLength(1));
    const key = keyOf(task_id);
    expect(ledgerAtSend?.engineData.satellite).toMatchObject({ id: SAT, key, run: 1, created: false });
    expect(host.of("peer.worker.start")[0]!.cmd).toMatchObject({ key, folder: "repo", engine: "claude", botId: BOT, task: task_id, run: 1, bypassPermissions: true, instructions: "Build it." });
    await vi.waitFor(() => expect(store.get(task_id).engineData.satellite).toMatchObject({ worker: "w1", created: true }));
    routing.apply(null as never, SAT, [
      entry("peer.event", { ...runRef(key), event: { type: "textDelta", text: "working" } }),
      entry("peer.report", { ...runRef(key), outcome: "done", text: "Built on the box." }),
    ] as never);
    await vi.waitFor(() => expect(port.delivered).toHaveLength(1));
    expect(port.delivered[0]!.text).toContain("Built on the box.");
    expect(store.get(task_id)).toMatchObject({ status: "done" });
  });

  it("ignores another satellite's entries for the run's key", async () => {
    const { core, host, port, satellite } = setup();
    host.auto = () => ({ worker: "w1", created: true });
    const { task_id } = await headHandoff(core, { instructions: "x", host: PLACE });
    const key = keyOf(task_id);
    await vi.waitFor(() => expect(core.get(task_id)?.engineData.satellite).toMatchObject({ worker: "w1", created: true }));
    satellite.apply("sat-other", [entry("peer.report", { ...runRef(key), outcome: "done", text: "forged" })]);
    satellite.apply(SAT, [entry("peer.report", { ...runRef(key, "w-other"), outcome: "done", text: "forged" })]);
    expect(port.delivered).toHaveLength(0);
    satellite.apply(SAT, [entry("peer.report", { ...runRef(key), outcome: "done", text: "real" })]);
    await vi.waitFor(() => expect(port.delivered).toHaveLength(1));
    expect(port.delivered[0]!.text).toContain("real");
  });
});

describe("review R12: satellite paths and unreadable answers", () => {
  it("a peer.note's files are satellite paths: named in the text with the place, never handed on as local files", async () => {
    const { core, host, satellite, notes } = setup();
    host.auto = () => ({ worker: "w1", created: true });
    const { task_id } = await headHandoff(core, { instructions: "x", host: PLACE });
    await vi.waitFor(() => expect(core.get(task_id)?.engineData.satellite).toMatchObject({ created: true }));
    const files = Array.from({ length: 25 }, (_, i) => `/home/u/repo/f${i}.txt`);
    files[0] = "/home/u/repo/a\nb.txt";
    satellite.apply(SAT, [entry("peer.note", { ...runRef(keyOf(task_id)), kind: "report", name: "w", message: "Half done.", files })]);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.note.files).toEqual([]);
    expect(notes[0]!.note.message).toMatch(/^Files on box\/repo \(paths on that machine, not this one\): \/home\/u\/repo\/a b\.txt, /);
    expect(notes[0]!.note.message).toContain("/home/u/repo/f19.txt (and 5 more)\nHalf done.");
    expect(notes[0]!.note.message).not.toContain("f20.txt");
  });

  it("an answer the primary cannot read after the satellite acted: the run ends and the satellite is told to cancel by key", async () => {
    const { core, host, port } = setup();
    const { task_id } = await headHandoff(core, { instructions: "x", host: PLACE });
    await vi.waitFor(() => expect(host.of("peer.worker.start")).toHaveLength(1));
    host.auto = () => ({ noted: true });
    host.of("peer.worker.start")[0]!.reject(Object.assign(new Error("The satellite's answer is not one this primary reads."), { kind: "invalid" }));
    await vi.waitFor(() => expect(port.delivered).toHaveLength(1));
    expect(port.delivered[0]!.text).toMatch(/refused this run/);
    await vi.waitFor(() => expect(host.of("peer.worker.cancel")).toHaveLength(1));
    expect(host.of("peer.worker.cancel")[0]!.cmd.key).toBe(keyOf(task_id));
  });

  it("a refusal (the satellite did not act) ends the run with no cancel sent", async () => {
    const { core, host, port } = setup();
    const { task_id } = await headHandoff(core, { instructions: "x", host: PLACE });
    await vi.waitFor(() => expect(host.of("peer.worker.start")).toHaveLength(1));
    host.of("peer.worker.start")[0]!.reject(Object.assign(new Error("no"), { kind: "answer", code: "E_FOLDER" }));
    await vi.waitFor(() => expect(port.delivered).toHaveLength(1));
    expect(port.delivered[0]!.text).toMatch(/refused this run \(E_FOLDER\): no/);
    expect(core.get(task_id)?.status).toBe("failed");
    expect(host.of("peer.worker.cancel")).toEqual([]);
  });
});

describe("review R12 after R11: a cancel names the whole worker, keys are per run, entries sent again", () => {
  /** A head handoff whose first run the satellite created (w1). */
  async function created(over: Parameters<typeof setup>[0] = {}) {
    const ctx = setup(over);
    ctx.host.auto = (cmd) => (cmd.type === "peer.worker.start" ? { worker: "w1", created: true } : undefined);
    const { task_id } = await headHandoff(ctx.core, { instructions: "x", host: PLACE });
    await vi.waitFor(() => expect(ctx.core.get(task_id)?.engineData.satellite).toMatchObject({ created: true }));
    ctx.host.auto = undefined;
    return { ...ctx, task_id };
  }

  it("a follow-up while the cancel of its worker is unanswered: no send until the cancel is answered", async () => {
    const { core, host, task_id } = await created();
    await core.cancel(task_id);
    await vi.waitFor(() => expect(host.of("peer.worker.cancel")).toHaveLength(1));
    await core.message({ task_id, message: "more" });
    expect(host.of("peer.worker.send")).toEqual([]);
    host.auto = () => ({ state: "accepted" });
    host.of("peer.worker.cancel")[0]!.resolve({ noted: true });
    await vi.waitFor(() => expect(host.of("peer.worker.send")).toHaveLength(1));
    expect(host.of("peer.worker.send")[0]!.cmd).toMatchObject({ worker: "w1", run: 2, key: keyOf(task_id, 2), message: "more" });
  });

  it("a cancel whose answer was lost stays owed: sent again first on the next link, the follow-up after its answer", async () => {
    const { core, host, satellite, task_id } = await created();
    await core.cancel(task_id);
    await vi.waitFor(() => expect(host.of("peer.worker.cancel")).toHaveLength(1));
    host.of("peer.worker.cancel")[0]!.reject(Object.assign(new Error("closed"), { kind: "lost" }));
    await vi.waitFor(() => expect(host.logs.some((line) => line.includes("cancel not answered"))).toBe(true));
    await core.message({ task_id, message: "more" });
    expect(host.of("peer.worker.send")).toEqual([]);
    host.auto = (cmd) => (cmd.type === "peer.worker.status" ? { items: cmd.keys.map((key: string) => ({ key, state: "unknown" })) }
      : cmd.type === "peer.worker.cancel" ? { noted: true } : { state: "accepted" });
    await satellite.reconcile(SAT);
    await vi.waitFor(() => expect(host.of("peer.worker.send")).toHaveLength(1));
    const types = host.sent.map((sent) => sent.cmd.type);
    expect(types.lastIndexOf("peer.worker.cancel")).toBeGreaterThan(0);
    expect(types.indexOf("peer.worker.send")).toBeGreaterThan(types.lastIndexOf("peer.worker.cancel"));
  });

  it("a status asked before the follow-up's send was accepted is stale for it: the run goes on (CS-02)", async () => {
    const { core, host, satellite, port, task_id } = await created();
    await core.cancel(task_id);
    await vi.waitFor(() => expect(host.of("peer.worker.cancel")).toHaveLength(1));
    host.of("peer.worker.cancel")[0]!.reject(Object.assign(new Error("closed"), { kind: "lost" }));
    await vi.waitFor(() => expect(host.logs.some((line) => line.includes("cancel not answered"))).toBe(true));
    await core.message({ task_id, message: "more" });
    const delivered = port.delivered.length;
    const pass = satellite.reconcile(SAT);
    await vi.waitFor(() => expect(host.of("peer.worker.status")).toHaveLength(1));
    expect(host.of("peer.worker.cancel")).toHaveLength(2);
    // The cancel is answered while the status is awaited: the follow-up's send goes and is accepted.
    host.auto = () => ({ state: "accepted" });
    host.of("peer.worker.cancel")[1]!.resolve({ noted: true });
    await vi.waitFor(() => expect(core.get(task_id)?.engineData.satellite).toMatchObject({ key: keyOf(task_id, 2), created: true }));
    host.of("peer.worker.status")[0]!.resolve({ items: [{ key: keyOf(task_id, 2), state: "unknown" }] });
    await pass;
    expect(core.get(task_id)?.status).toBe("running");
    expect(port.delivered).toHaveLength(delivered);
    expect(host.of("peer.worker.send")).toHaveLength(1);
  });

  it("a follow-up made while offline is unknown there: once linked it is sent, never ended as lost", async () => {
    const { core, host, satellite, port, task_id } = await created();
    satellite.apply(SAT, [entry("peer.report", { ...runRef(keyOf(task_id)), outcome: "done", text: "first" })]);
    await vi.waitFor(() => expect(port.delivered).toHaveLength(1));
    host.states.set(SAT, "offline");
    await core.message({ task_id, message: "more" });
    expect(host.of("peer.worker.send")).toEqual([]);
    host.states.set(SAT, "live");
    host.auto = (cmd) => (cmd.type === "peer.worker.status" ? { items: cmd.keys.map((key: string) => ({ key, state: "unknown" })) } : { state: "accepted" });
    await satellite.reconcile(SAT);
    await vi.waitFor(() => expect(host.of("peer.worker.send")).toHaveLength(1));
    expect(host.of("peer.worker.send")[0]!.cmd.key).toBe(keyOf(task_id, 2));
    expect(port.delivered).toHaveLength(1);
    expect(core.get(task_id)?.status).toBe("running");
  });

  it("a follow-up the satellite accepted and later calls unknown is interrupted, never sent again", async () => {
    const { core, host, satellite, port, task_id } = await created();
    satellite.apply(SAT, [entry("peer.report", { ...runRef(keyOf(task_id)), outcome: "done", text: "first" })]);
    await vi.waitFor(() => expect(port.delivered).toHaveLength(1));
    host.auto = () => ({ state: "accepted" });
    await core.message({ task_id, message: "more" });
    await vi.waitFor(() => expect(core.get(task_id)?.engineData.satellite).toMatchObject({ key: keyOf(task_id, 2), created: true }));
    host.auto = (cmd) => (cmd.type === "peer.worker.status" ? { items: cmd.keys.map((key: string) => ({ key, state: "unknown" })) } : { state: "accepted" });
    await satellite.reconcile(SAT);
    await vi.waitFor(() => expect(port.delivered).toHaveLength(2));
    expect(port.delivered[1]!.text).toMatch(/no longer knows this run/);
    expect(host.of("peer.worker.send")).toHaveLength(1);
  });

  it("entries sent again (a rotate re-sends acked ones): one note and one report; a new body under a reused seq is applied", async () => {
    const { satellite, port, notes, task_id } = await created();
    const key = keyOf(task_id);
    const note = (seq: number, message: string) => ({ seq, ...entry("peer.note", { ...runRef(key), kind: "report", name: "w", message, files: [] }) });
    satellite.apply(SAT, [note(5, "half")]);
    satellite.apply(SAT, [note(5, "half")]);
    expect(notes.map((n) => n.note.message)).toEqual(["half"]);
    satellite.apply(SAT, [note(5, "restored")]);
    expect(notes.map((n) => n.note.message)).toEqual(["half", "restored"]);
    const report = { seq: 6, ...entry("peer.report", { ...runRef(key), outcome: "done", text: "end" }) };
    satellite.apply(SAT, [note(5, "half"), report]);
    satellite.apply(SAT, [note(5, "half"), report]);
    await vi.waitFor(() => expect(port.delivered).toHaveLength(1));
    expect(notes).toHaveLength(2);
    expect(port.delivered).toHaveLength(1);
  });

  it("an event written in its smallest form there shows its text as left out (CS-14)", async () => {
    const { satellite, port, task_id } = await created();
    const key = keyOf(task_id);
    satellite.apply(SAT, [
      entry("peer.event", { ...runRef(key), event: { type: "textDelta", leftOut: "[left out on the satellite: this entry could not be written as it was]" } }),
      entry("peer.report", { ...runRef(key), outcome: "done", text: "" }),
    ]);
    await vi.waitFor(() => expect(port.delivered).toHaveLength(1));
    expect(port.delivered[0]!.text).toContain("[left out on the satellite: this entry could not be written as it was]");
  });
});

describe("host: head only, never with isolated_git / role / subagent_type / artifact (no chaining)", () => {
  it("refuses host from any caller that is not a head, with nothing recorded or sent", async () => {
    const { core, host, store } = setup();
    // A worker's or a model's JSON cannot carry the head's mark.
    await expect(core.handoff("satellite-peer", { instructions: "x", host: PLACE })).rejects.toThrow(/Only a head/);
    // A plugin's handoff (startedBy) is never a head's, even with the mark.
    await expect(core.handoff("satellite-peer", { instructions: "x", host: PLACE, [HEAD_HANDOFF]: true }, { plugin: "p", hash: "0".repeat(64) })).rejects.toThrow(/Only a head/);
    // host on a local worker's adapter is refused too.
    await expect(core.handoff("claude-process", { instructions: "x", host: PLACE, [HEAD_HANDOFF]: true })).rejects.toThrow(/host/);
    expect(store.records).toEqual([]);
    expect(host.sent).toEqual([]);
  });

  it.each(["isolated_git", "role", "subagent_type", "artifact"])("refuses host together with %s", async (param) => {
    const { core, host, store } = setup();
    await expect(headHandoff(core, { instructions: "x", host: PLACE, [param]: param === "isolated_git" ? true : "something" })).rejects.toThrow(new RegExp(`host does not go with ${param}`));
    expect(store.records).toEqual([]);
    expect(host.sent).toEqual([]);
  });

  it("refuses host when the switch is off, the place is not offered, its engine is not, or setup is in progress", async () => {
    const { core, host, store } = setup();
    host.on = false;
    await expect(headHandoff(core, { instructions: "x", host: PLACE })).rejects.toThrow(/turned off/);
    host.on = true;
    await expect(headHandoff(core, { instructions: "x", host: "box/other" })).rejects.toThrow(/No place named/);
    host.engines = [];
    await expect(headHandoff(core, { instructions: "x", host: PLACE })).rejects.toThrow(/takes no claude workers/);
    host.engines = ["claude"];
    host.setup = "Setup of box is in progress.";
    await expect(headHandoff(core, { instructions: "x", host: PLACE })).rejects.toThrow(/in progress/);
    expect(store.records).toEqual([]);
    expect(host.sent).toEqual([]);
  });

  it("a member without satellite workers refuses host; an empty host is a local handoff", async () => {
    const { core, local } = setup({ satellites: false });
    expect(() => core.route({ instructions: "x", host: PLACE })).toThrow(/host is not available/);
    const route = core.route({ instructions: "x", host: "" });
    expect(route.kind).toBe("claude-process");
    expect(Object.hasOwn(route.args, "host")).toBe(false);
    await core.handoff(route.kind, route.args);
    expect(local.started).toBe(1);
  });
});

describe("cancel: recorded first, rechecked before any send (CS-02)", () => {
  it("a cancel during an offline period: no start is ever sent, also after the link is back", async () => {
    const { core, host, satellite } = setup();
    host.states.set(SAT, "offline");
    const { task_id } = await headHandoff(core, { instructions: "x", host: PLACE });
    expect(host.sent).toEqual([]);
    await core.cancel(task_id);
    host.states.set(SAT, "live");
    host.auto = (cmd) => (cmd.type === "peer.worker.status" ? { items: cmd.keys.map((key: string) => ({ key, state: "unknown" })) } : { worker: "w1", created: true });
    await satellite.reconcile(SAT);
    expect(host.of("peer.worker.start")).toEqual([]);
    expect(host.of("peer.worker.cancel")).toEqual([]);
  });

  it("a waiting start goes once the link is back (status by key first), unless the switch went off meanwhile", async () => {
    const { core, host, satellite, port } = setup();
    host.states.set(SAT, "offline");
    const first = await headHandoff(core, { instructions: "one", host: PLACE });
    host.states.set(SAT, "live");
    const status = satellite.reconcile(SAT);
    await vi.waitFor(() => expect(host.of("peer.worker.status")).toHaveLength(1));
    // The switch goes off while the status answer is awaited: the start that answer would allow is not sent.
    host.on = false;
    host.of("peer.worker.status")[0]!.resolve({ items: [{ key: keyOf(first.task_id), state: "unknown" }] });
    await status;
    expect(host.of("peer.worker.start")).toEqual([]);
    await vi.waitFor(() => expect(port.delivered).toHaveLength(1));
    expect(port.delivered[0]!.text).toMatch(/turned off/);
  });

  it("a cancel while the status answer is awaited: the start that answer would allow is never sent", async () => {
    const { core, host, satellite } = setup();
    host.states.set(SAT, "offline");
    const { task_id } = await headHandoff(core, { instructions: "x", host: PLACE });
    host.states.set(SAT, "live");
    const status = satellite.reconcile(SAT);
    await vi.waitFor(() => expect(host.of("peer.worker.status")).toHaveLength(1));
    await core.cancel(task_id);
    host.of("peer.worker.status")[0]!.resolve({ items: [{ key: keyOf(task_id), state: "unknown" }] });
    await status;
    expect(host.of("peer.worker.start")).toEqual([]);
  });

  it("reconcile calls while one is under way (repeated resets) make at most one more status pass", async () => {
    const { core, host, satellite } = setup();
    host.states.set(SAT, "offline");
    await headHandoff(core, { instructions: "x", host: PLACE });
    host.states.set(SAT, "live");
    const first = satellite.reconcile(SAT);
    for (let i = 0; i < 20; i += 1) void satellite.reconcile(SAT);
    await vi.waitFor(() => expect(host.of("peer.worker.status")).toHaveLength(1));
    host.auto = (cmd) => (cmd.type === "peer.worker.status" ? { items: cmd.keys.map((key: string) => ({ key, worker: "w1", run: 1, state: "running" })) } : undefined);
    host.of("peer.worker.status")[0]!.resolve({ items: [] });
    await first;
    expect(host.of("peer.worker.status")).toHaveLength(2);
  });

  it("a cancel while the start is under way: the satellite hears the cancel by key once the start is answered", async () => {
    const { core, host } = setup();
    const { task_id } = await headHandoff(core, { instructions: "x", host: PLACE });
    await vi.waitFor(() => expect(host.of("peer.worker.start")).toHaveLength(1));
    await core.cancel(task_id);
    host.auto = () => ({ noted: true });
    host.of("peer.worker.start")[0]!.resolve({ worker: "w1", created: true });
    await vi.waitFor(() => expect(host.of("peer.worker.cancel").length).toBeGreaterThan(0));
    expect(host.of("peer.worker.cancel").every((s) => s.cmd.key === keyOf(task_id))).toBe(true);
  });
});

describe("restart and reconcile (CS-11, CS-13)", () => {
  it("primary killed between pending and the satellite's reply: after restart one worker, the same key, the report reaches the head", async () => {
    const store = new MemoryStore();
    const before = setup({ store });
    const { task_id } = await headHandoff(before.core, { instructions: "x", host: PLACE });
    await vi.waitFor(() => expect(before.host.of("peer.worker.start")).toHaveLength(1));
    const key = keyOf(task_id);
    expect(store.get(task_id)).toMatchObject({ status: "running", engineData: { satellite: { key, created: false } } });
    // The app dies here: the start's answer never comes. A new app reads the same ledger.
    const host = new FakeHost();
    const satelliteWorkers = new Set<string>();
    host.auto = (cmd) => {
      if (cmd.type === "peer.worker.status") return { items: cmd.keys.map((k: string) => ({ key: k, state: "unknown" })) };
      if (cmd.type === "peer.worker.start") { const created = !satelliteWorkers.has(cmd.key); satelliteWorkers.add(cmd.key); return { worker: "w1", created }; }
      return undefined;
    };
    // The satellite got the first start (its answer was lost): it already has the worker for the key.
    satelliteWorkers.add(key);
    const after = setup({ store, host });
    await vi.waitFor(() => expect(host.of("peer.worker.start")).toHaveLength(1));
    expect(host.of("peer.worker.start")[0]!.cmd.key).toBe(key);
    expect(satelliteWorkers.size).toBe(1);
    expect(store.records).toHaveLength(1);
    await vi.waitFor(() => expect(store.get(task_id)).toMatchObject({ status: "running", engineData: { satellite: { worker: "w1", created: true } } }));
    after.routing.apply(null as never, SAT, [entry("peer.report", { ...runRef(key), outcome: "done", text: "Done after the restart." })] as never);
    await vi.waitFor(() => expect(after.port.delivered).toHaveLength(1));
    expect(after.port.delivered[0]!.text).toContain("Done after the restart.");
    expect(after.local.started).toBe(0);
  });

  it("restart after the satellite created the worker: asked by key only (no start, no send), its report reaches the head", async () => {
    const store = new MemoryStore();
    const before = setup({ store });
    before.host.auto = () => ({ worker: "w1", created: true });
    const { task_id } = await headHandoff(before.core, { instructions: "x", host: PLACE });
    await vi.waitFor(() => expect(store.get(task_id).engineData.satellite).toMatchObject({ worker: "w1", created: true }));
    const host = new FakeHost();
    host.auto = (cmd) => (cmd.type === "peer.worker.status" ? { items: cmd.keys.map((key: string) => ({ key, worker: "w1", run: 1, state: "running" })) } : undefined);
    const after = setup({ store, host });
    await vi.waitFor(() => expect(host.of("peer.worker.status")).toHaveLength(1));
    expect(host.sent.map((s) => s.cmd.type)).toEqual(["peer.worker.status"]);
    after.routing.apply(null as never, SAT, [entry("peer.report", { ...runRef(keyOf(task_id)), outcome: "done", text: "Still done." })] as never);
    await vi.waitFor(() => expect(after.port.delivered).toHaveLength(1));
    expect(after.port.delivered[0]!.text).toContain("Still done.");
  });

  it("entries for a run being taken up again roll the batch back (read again, never lost)", () => {
    const store = new MemoryStore();
    const record = { id: "00000000-0000-4000-8000-0000000000aa", key: keyOf("00000000-0000-4000-8000-0000000000aa") };
    const host = new FakeHost();
    const adapter = new SatelliteWorkerAdapter("claude", host);
    let applied: unknown;
    adapter.bind({
      all: () => [{ id: record.id, adapter: "satellite-peer", run: 1, status: "interrupted", engineData: { satellite: { id: SAT, folder: "repo", place: PLACE, key: record.key, run: 1 } } } as unknown as WorkerLedgerRecord],
      reattach: () => {
        try { adapter.apply(SAT, [entry("peer.report", { ...runRef(record.key), outcome: "done", text: "x" })]); } catch (error) { applied = error; }
      },
      notifyOwner: () => undefined,
    });
    expect(String(applied)).toMatch(/taken up again/);
    expect(store.records).toEqual([]);
  });

  it("`unknown` for a key the satellite once created: the run ends interrupted, never started again", async () => {
    const { core, host, satellite, port, store } = setup();
    host.auto = (cmd) => (cmd.type === "peer.worker.start" ? { worker: "w1", created: true } : { items: cmd.keys.map((key: string) => ({ key, state: "unknown" })) });
    const { task_id } = await headHandoff(core, { instructions: "x", host: PLACE });
    await vi.waitFor(() => expect(store.get(task_id).engineData.satellite).toMatchObject({ created: true }));
    await satellite.reconcile(SAT);
    await vi.waitFor(() => expect(port.delivered).toHaveLength(1));
    expect(port.delivered[0]!.text).toMatch(/no longer knows this run/);
    expect(host.of("peer.worker.start")).toHaveLength(1);
  });

  it("peer.interrupted ends the run with that outcome in its report", async () => {
    const { core, host, satellite, port } = setup();
    host.auto = () => ({ worker: "w1", created: true });
    const { task_id } = await headHandoff(core, { instructions: "x", host: PLACE });
    await vi.waitFor(() => expect(host.of("peer.worker.start")).toHaveLength(1));
    satellite.apply(SAT, [entry("peer.interrupted", { ...runRef(keyOf(task_id)), reason: "restart" })]);
    await vi.waitFor(() => expect(port.delivered).toHaveLength(1));
    expect(port.delivered[0]!.text).toMatch(/interrupted: the satellite's botlingd restarted/);
  });

  it.each([
    ["removed", (host: FakeHost) => { host.states.delete(SAT); }, /gone: this worker's satellite was removed/],
    ["in setup", (host: FakeHost) => { host.setup = "Setup of box is in progress."; }, /Setup of box is in progress/],
    ["switched off", (host: FakeHost) => { host.on = false; }, /turned off/],
  ] as const)("a follow-up when the satellite is %s: rechecked where it is sent, nothing sent, the run ends with a report", async (_what, change, text) => {
    const { core, host, satellite, port } = setup();
    host.auto = () => ({ worker: "w1", created: true });
    const { task_id } = await headHandoff(core, { instructions: "x", host: PLACE });
    await vi.waitFor(() => expect(core.get(task_id)?.engineData.satellite).toMatchObject({ created: true }));
    satellite.apply(SAT, [entry("peer.report", { ...runRef(keyOf(task_id)), outcome: "done", text: "first" })]);
    await vi.waitFor(() => expect(port.delivered).toHaveLength(1));
    change(host);
    await core.message({ task_id, message: "more" });
    await vi.waitFor(() => expect(port.delivered).toHaveLength(2));
    expect(port.delivered[1]!.text).toMatch(text);
    expect(host.of("peer.worker.send")).toEqual([]);
  });

  it("a satellite removed mid-run ends the task gone, with a report", async () => {
    const { core, host, routing, port, store } = setup();
    host.auto = () => ({ worker: "w1", created: true });
    const { task_id } = await headHandoff(core, { instructions: "x", host: PLACE });
    await vi.waitFor(() => expect(host.of("peer.worker.start")).toHaveLength(1));
    host.states.delete(SAT);
    routing.gone(SAT);
    await vi.waitFor(() => expect(port.delivered).toHaveLength(1));
    expect(port.delivered[0]!.text).toMatch(/^gone:|gone: this worker's satellite was removed/m);
    expect(store.get(task_id).status).toBe("failed");
  });
});
