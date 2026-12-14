// R16 · Satellite worker transcript mirror + host badge (core side). A satellite worker's `peer.event`s go through the
// same worker pipeline as a local worker's events (no second transcript schema); an entry re-sent after a stream reset
// is not shown twice; the host badge (`<machine>/<folder>`, offline / gone) is read now from the satellites' source and
// put on the row, the receipt step and the worker's own view; a satellite's state change redraws only what changed.
import { describe, expect, it, vi } from "vitest";
import type { HeadItem } from "../../src/core/agent/codex";
import { SubagentView } from "../../src/contract";
import { stepView, subagentView } from "../../src/core/bot/view-functions";
import { SatelliteBadges } from "../../src/core/bot/satellite-badges";
import { readSubagent, SubagentBook, type SubagentRecord } from "../../src/core/subagents";
import type { StepRecord } from "../../src/core/store/records";
import {
  HEAD_HANDOFF, WorkerCore,
  type CoordinatorPort, type HandoffArgs, type RunHandle, type WorkerAdapter, type WorkerLedgerRecord, type WorkerReport, type WorkerStore,
} from "../../src/core/worker-core";
import {
  peerRunKey, satelliteAdapterFor, satelliteHostOf, SatelliteWorkerAdapter, type SatelliteState, type SatelliteWorkersHost, type SatelliteWorkersSource,
} from "../../src/core/worker-core/satellite";
import { SatelliteRouting } from "../../src/server/satellites/routing";

const SERVER = "srv-primary";
const BOT = "bot_main";
const SAT = "sat1";
const PLACE = "box/repo";

class MemoryStore implements WorkerStore {
  records: WorkerLedgerRecord[] = [];
  load() { return structuredClone(this.records); }
  save(records: readonly WorkerLedgerRecord[]) { this.records = structuredClone([...records]); }
}

class FakePort implements CoordinatorPort {
  delivered: { report: WorkerReport; text: string }[] = [];
  readonly ack = "none" as const;
  deliver(report: WorkerReport, text: string) { this.delivered.push({ report, text }); return "taken" as const; }
}

/** A local Claude worker whose run handle the test drives (the same events a real one emits). */
class LocalAdapter implements WorkerAdapter {
  readonly kind = "claude-process" as const;
  readonly engine = "claude" as const;
  readonly steersRunning = true;
  handle: RunHandle | null = null;
  start(_r: Readonly<WorkerLedgerRecord>, _w: string, handle: RunHandle) { this.handle = handle; }
  stop() { return { cleaned: true }; }
  answer() {}
  recover() { return { state: "clean" as const }; }
  async close() {}
}

class FakeHost implements SatelliteWorkersHost {
  states = new Map<string, SatelliteState>([[SAT, "live"]]);
  serverId() { return SERVER; }
  bot() { return { id: BOT, name: "Main" }; }
  bypassPermissions() { return false; }
  enabled() { return true; }
  place(host: string) { return host === PLACE ? { satelliteId: SAT, folder: "repo", engines: ["claude"] } : { error: `No place named ${host}.` }; }
  state(id: string) { return this.states.get(id) ?? "gone"; }
  async request<T>(_id: string, cmd: { type: string }): Promise<T> {
    return (cmd.type === "peer.worker.start" ? { worker: "w1", created: true } : { noted: true }) as T;
  }
  log() {}
}

let n = 0;
function setup() {
  const host = new FakeHost();
  const store = new MemoryStore();
  const port = new FakePort();
  const items: HeadItem[] = [];
  const notes: string[] = [];
  const satellite = new SatelliteWorkerAdapter("claude", host);
  const local = new LocalAdapter();
  const core = new WorkerCore({
    store, port, sink: { item: (item) => items.push(item) }, adapters: [local, satellite],
    ownerSessionId: () => "coord", log: () => undefined, now: () => 1000, note: (note) => { notes.push(note.message); return true; },
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
  });
  satellite.bind(core);
  const routing = new SatelliteRouting();
  routing.add(satellite);
  return { host, store, port, items, notes, satellite, local, core, routing };
}

function headHandoff(core: WorkerCore, args: HandoffArgs) {
  const route = core.route({ ...args, [HEAD_HANDOFF]: true });
  return core.handoff(route.kind, route.args);
}

const keyOf = (taskId: string, run = 1) => peerRunKey(SERVER, BOT, taskId, run);
const runRef = (key: string) => ({ key, worker: "w1", run: 1 });
/** A stream entry as the link hands it over: its kind, body and place (seq, hlc). */
const at = (seq: number, kind: string, body: Record<string, unknown>, ms = 5_000 + seq) => ({ kind, body, seq, hlc: { ms, c: 0 } });

/** The worker's transcript items as the head's sink took them, with its id made neutral. */
function transcript(items: HeadItem[], taskId: string) {
  return JSON.parse(JSON.stringify(items.filter((item) => "parent" in item && item.parent === taskId && ["subagentText", "toolUse", "toolResult"].includes(item.kind))).replaceAll(taskId, "T"));
}

const EVENTS = [
  { type: "textDelta", text: "Looking at the repo. " },
  { type: "toolUse", id: "t1", tool: "Bash", title: "Run tests", detail: "npm test" },
  { type: "toolResult", id: "t1", output: "12 passed", failed: false },
  { type: "textWhole", text: "All green.", phase: "final" },
] as const;

async function satelliteRun() {
  const s = setup();
  const { task_id } = await headHandoff(s.core, { instructions: "Test it.", name: "Tester", host: PLACE });
  await vi.waitFor(() => expect(s.core.get(task_id)?.engineData.satellite).toMatchObject({ worker: "w1", created: true }));
  return { ...s, task_id, key: keyOf(task_id) };
}

describe("R16: the mirrored transcript is a local worker's transcript (no second schema)", () => {
  it("peer.events give the head exactly the items the same events of a local worker give", async () => {
    const remote = await satelliteRun();
    remote.satellite.apply(SAT, EVENTS.map((event, i) => at(i + 1, "peer.event", { ...runRef(remote.key), event })));

    const here = setup();
    const { task_id } = await headHandoff(here.core, { instructions: "Test it.", name: "Tester" });
    await vi.waitFor(() => expect(here.local.handle).not.toBeNull());
    for (const event of EVENTS) here.local.handle!.emit(event.type === "toolUse" ? { ...event, input: {} } : event);

    const mirrored = transcript(remote.items, remote.task_id);
    expect(mirrored.length).toBeGreaterThanOrEqual(3);
    expect(mirrored).toEqual(transcript(here.items, task_id));
  });
});

describe("R16: an entry re-sent after a reset is not shown twice", () => {
  it("the same seq and body again (a rotate re-sends both; R12's per-run seen set) is skipped: events and notes appear once", async () => {
    const { satellite, items, notes, task_id, key } = await satelliteRun();
    const batch = [
      at(1, "peer.event", { ...runRef(key), event: { type: "toolUse", id: "t1", tool: "Bash", title: "ls", detail: "ls" } }),
      at(2, "peer.note", { ...runRef(key), kind: "report", name: "w", message: "Half done.", files: [] }),
    ];
    satellite.apply(SAT, batch);
    // The satellite retired its logId and sends what it keeps again from the oldest, under the new logId.
    satellite.apply(SAT, batch.map((entry) => structuredClone(entry)));
    expect(items.filter((item) => item.kind === "toolUse" && "parent" in item && item.parent === task_id)).toHaveLength(1);
    expect(notes).toEqual(["Half done."]);
  });

  it("a new entry at an old seq (the satellite's data went back: another body) is taken", async () => {
    const { satellite, items, task_id, key } = await satelliteRun();
    const tool = (id: string) => ({ ...runRef(key), event: { type: "toolUse", id, tool: "Bash", title: id, detail: id } });
    satellite.apply(SAT, [at(1, "peer.event", tool("t1"))]);
    satellite.apply(SAT, [at(1, "peer.event", tool("t2"), 9_000)]);
    expect(items.filter((item) => item.kind === "toolUse" && "parent" in item && item.parent === task_id).map((item) => (item as { title: string }).title)).toEqual(["t1", "t2"]);
  });

  it("an entry with no place in a stream (no seq) is never taken as seen", async () => {
    const { satellite, notes, key } = await satelliteRun();
    const note = { kind: "peer.note", body: { ...runRef(key), kind: "report", name: "w", message: "again", files: [] } };
    satellite.apply(SAT, [note]);
    satellite.apply(SAT, [note]);
    expect(notes).toEqual(["again", "again"]);
  });

  it("the report after a re-sent batch still ends the run once", async () => {
    const { satellite, port, key } = await satelliteRun();
    const event = at(1, "peer.event", { ...runRef(key), event: { type: "textDelta", text: "x" } });
    satellite.apply(SAT, [event]);
    satellite.apply(SAT, [event, at(2, "peer.report", { ...runRef(key), outcome: "done", text: "Done there." })]);
    await vi.waitFor(() => expect(port.delivered).toHaveLength(1));
    expect(port.delivered[0]!.text).toContain("Done there.");
  });
});

const LINE_BREAKS = new RegExp("[\\n\\u2028]");
const record = (over: Partial<WorkerLedgerRecord> & { engineData?: Record<string, unknown> }) => ({
  adapter: "satellite-peer", status: "running", engineData: { satellite: { id: SAT, folder: "repo", place: PLACE, worker: "w1", created: true } }, ...over,
}) as WorkerLedgerRecord;

describe("R16: the host badge", () => {
  it("names the place as one clean line, capped, and reads the satellite's state now", () => {
    const states = new Map<string, SatelliteState>([[SAT, "live"]]);
    const state = (id: string) => states.get(id) ?? "gone";
    expect(satelliteHostOf(record({}), state)).toEqual({ place: PLACE, state: "live" });
    states.set(SAT, "offline");
    expect(satelliteHostOf(record({}), state)).toEqual({ place: PLACE, state: "offline" });
    const messy = record({ engineData: { satellite: { id: SAT, folder: "repo", place: `box\n/re\u2028po${"x".repeat(300)}` } } });
    const badge = satelliteHostOf(messy, state)!;
    expect(badge.place).not.toMatch(LINE_BREAKS);
    expect(badge.place.length).toBeLessThanOrEqual(200);
    expect(badge.place.startsWith("box /re po")).toBe(true);
  });

  it("offline only on a run under way; gone on any run of a removed satellite", () => {
    expect(satelliteHostOf(record({ status: "done" }), () => "offline")?.state).toBe("live");
    expect(satelliteHostOf(record({ status: "failed" }), () => "gone")?.state).toBe("gone");
    expect(satelliteHostOf(record({ status: "running" }), () => "gone")?.state).toBe("gone");
  });

  it("is absent for a local worker, a record with no satellite and no record", () => {
    expect(satelliteHostOf(record({ adapter: "claude-process" }), () => "live")).toBeUndefined();
    expect(satelliteHostOf(record({ engineData: {} }), () => "live")).toBeUndefined();
    expect(satelliteHostOf(undefined, () => "live")).toBeUndefined();
  });

  it("goes on the receipt step and the worker's own view, and on nothing of a local worker", () => {
    const child = readSubagent({ id: "w-sat", description: "Tester", prompt: "p", type: "claude-worker", status: "running", background: true, startedAt: 0, steps: [] })!;
    const book = new SubagentBook([child]);
    const step: StepRecord = { id: "w-sat", kind: "subagent", tool: "app_handoff", title: "Tester", failed: false, done: false };
    expect(stepView(step, book).satellite).toBeUndefined();
    expect(SubagentView.parse(subagentView(child, "Main", book)).satellite).toBeUndefined();
    book.satelliteOf = (id) => (id === "w-sat" ? { place: PLACE, state: "offline" } : undefined);
    expect(stepView(step, book).satellite).toEqual({ place: PLACE, state: "offline" });
    expect(stepView({ ...step, kind: "tool" }, book).satellite).toBeUndefined();
    const view = SubagentView.parse(subagentView(child, "Main", book));
    expect(view.satellite).toEqual({ place: PLACE, state: "offline" });
  });
});

describe("R16: a satellite's state change draws its workers again", () => {
  function badges(records: WorkerLedgerRecord[], state: () => SatelliteState) {
    const views = new Map(records.map((r, i) => [`w${i}`, { ...r, id: `w${i}` }]));
    const redrawn: string[] = [];
    let rows = 0;
    const source: Pick<SatelliteWorkersSource, "state"> = { state };
    const subs = new Map<string, SubagentRecord>([...views.keys()].map((id) => [id, { id } as SubagentRecord]));
    const b = new SatelliteBadges({
      workerViews: () => views, source: () => source, subagent: (id) => subs.get(id),
      redraw: (subagent) => redrawn.push(subagent.id), rowsChanged: () => { rows += 1; },
    });
    return { b, redrawn, rows: () => rows };
  }

  it("redraws runs under way of that satellite once per real change; ended ones only through the rows", () => {
    let now: SatelliteState = "offline";
    const other = record({ engineData: { satellite: { id: "sat2", folder: "f", place: "other/f" } } });
    const { b, redrawn, rows } = badges([record({}), record({ status: "done" }), other, record({ adapter: "claude-process" })], () => now);
    b.changed(SAT);
    expect(redrawn).toEqual(["w0"]);
    expect(rows()).toBe(1);
    b.changed(SAT); // the link's next status with the same badge: nothing drawn again
    expect(redrawn).toEqual(["w0"]);
    expect(rows()).toBe(1);
    now = "live";
    b.changed(SAT);
    expect(redrawn).toEqual(["w0", "w0"]);
    expect(rows()).toBe(2);
    now = "gone";
    b.changed(SAT);
    expect(redrawn).toEqual(["w0", "w0", "w0"]);
    expect(rows()).toBe(3);
  });

  it("the routing tells every follower on a link change and after a removal", () => {
    const routing = new SatelliteRouting();
    const told: string[] = [];
    const gone: string[] = [];
    routing.add({ apply() {}, reconcile: async () => undefined, gone: (id) => gone.push(id), stateChanged: (id) => told.push(`a:${id}`) });
    routing.add({ apply() {}, reconcile: async () => undefined, gone() {} }); // an older follower with no redraw
    routing.stateChanged(SAT);
    routing.gone("sat2");
    expect(told).toEqual([`a:${SAT}`, "a:sat2"]);
    expect(gone).toEqual(["sat2"]);
  });

  it("a bot's adapter passes the change on to its badges (SubagentBook.satelliteChanged)", () => {
    const told: string[] = [];
    let follower: SatelliteWorkerAdapter | null = null;
    const source: SatelliteWorkersSource = {
      serverId: () => SERVER, place: () => ({ error: "none" }), state: () => "live", log() {},
      request: <T,>() => Promise.reject<T>(new Error("not asked here")),
      follow: (adapter) => { follower = adapter; return () => { follower = null; }; },
    };
    const made = satelliteAdapterFor("claude", {
      options: { satelliteWorkers: source, satellitesEnabled: () => true }, id: BOT, profile: { name: "Main" }, log() {},
      subagents: { satelliteChanged: (id) => told.push(id) },
    });
    made.bind({ all: () => [], reattach() {}, notifyOwner() {} });
    expect(follower).toBe(made.adapters[0]);
    const routing = new SatelliteRouting();
    routing.add(made.adapters[0]!);
    routing.stateChanged(SAT);
    expect(told).toEqual([SAT]);
  });
});
