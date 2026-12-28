// Botling 3 exports for bots (src/server/exports, protocol v1 §7.5): chat.json, pins.json, subagents.json, specs.json
// and tasks.json written from server.db in the 2.x format and place. The golden tests drive the same chat through 2.x's
// FileBotStore and through DbBotStore + exports and compare the files; the timing tests use a fake clock (nothing
// sleeps): debounce after commit, at once at turn end, and stale files rewritten at start.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Event as ContractEvent } from "../../src/contract";
import { FileBotStore, type BotStore } from "../../src/core/store/bot-store";
import { HISTORY_LIMIT, type ChatRecord } from "../../src/core/store/records";
import { setSlowPerfLog, slowPerf } from "../../src/core/perf-slow";
import { runPromise } from "../../src/core/effect/runtime";
import { DbBotStores, readCommittedRows } from "../../src/server/botstore";
import { BotlingdEngine } from "../../src/server/botlingd-engine";
import { startContent } from "../../src/server/botlingd-start";
import { makeLater } from "../../src/server/botlingd-start-context";
import type { TurnEngine } from "../../src/server/effects";
import { BotExports, botExportCallbacks, EXPORT_FILES, type ExportResult } from "../../src/server/exports";
import type { Clock, TimerHandle } from "../../src/server/live/clock";
import { openServerStore, type ServerStore } from "../../src/server/store";

class FakeClock implements Clock {
  private t = 1_000_000;
  private timers: Array<{ at: number; run: () => void; handle: object }> = [];
  now(): number { return this.t; }
  setTimeout(run: () => void, ms: number): TimerHandle {
    const handle = {};
    this.timers.push({ at: this.t + ms, run, handle });
    return handle;
  }
  clearTimeout(handle: TimerHandle): void { this.timers = this.timers.filter((timer) => timer.handle !== handle); }
  get pending(): number { return this.timers.length; }
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      const due = this.timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers.splice(this.timers.indexOf(due), 1);
      this.t = due.at;
      due.run();
    }
    this.t = end;
  }
}

const roots: string[] = [];
const temp = (prefix: string) => { const root = mkdtempSync(join(tmpdir(), prefix)); roots.push(root); return root; };
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const uuid = (n: number) => `B0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const line = (n: number, extra: object = {}): ChatRecord => ({ id: uuid(n), role: n % 2 ? "user" : "bot", text: `line ${n}`, date: 800_000_000 + n, ...extra } as ChatRecord);
const step = (id: string, extra: object = {}) => ({ id, kind: "tool" as const, tool: "Read", title: id, failed: false, done: true, ...extra });

/** JSON with every object's keys sorted, so key order does not count. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted((value as Record<string, unknown>)[key])]));
  return value;
}
const readSorted = (path: string) => JSON.stringify(sorted(JSON.parse(readFileSync(path, "utf8"))));

let server: ServerStore;
let stores: DbBotStores;
let exports: BotExports;
let clock: FakeClock;
let results: ExportResult[];
let errors: unknown[];
const opened = new Map<string, string>();

let dataDir: string;

/** Opens server.db in `dataDir` (the same file again after `close`), the bot stores and the exports. */
async function open(options: { wire?: boolean } = {}) {
  server = await openServerStore(dataDir);
  results = []; errors = [];
  exports = new BotExports({
    openReader: () => server.openReader(),
    clock,
    settled: (botId) => stores.settled(botId),
    onError: (_botId, error) => errors.push(error),
    onExported: (result) => results.push(result),
  });
  opened.clear();
  stores = new DbBotStores(server, options.wire === false ? {} : botExportCallbacks(opened, exports));
}

/** Lets `ms` pass and waits for the exports that started. */
async function advance(ms: number) {
  clock.advance(ms);
  await exports.idle();
}

async function close() {
  exports.close();
  await stores.durable().catch(() => {});
  await stores.close();
  await server.close();
}

beforeEach(async () => { clock = new FakeClock(); dataDir = temp("botling-exports-db-"); await open(); });
afterEach(async () => { await close(); });

/** The same chat, applied to any BotStore: lines (with displays and keys 2.x does not know), pins, specs, subagents with steps, edits. */
function script(store: BotStore) {
  const lines = Array.from({ length: 6 }, (_, i) => line(i + 1));
  lines[1] = line(2, { displays: [{ component: "botling.chart", data: { points: [1, 2, 3] } }], futureKey: { kept: true } });
  store.saveMessages(lines);
  store.saveList("pins.json", [{ id: "pin-1", component: "botling.board", size: "3x2", data: { a: 1 } }]);
  store.saveList("specs.json", [{ id: "spec-1", title: "Plan", body: "do it" }]);
  store.saveList("tasks.json", [{ id: "task-1", title: "old task" }]);
  store.stageSubagentLine("sa-1", { k: "step", step: step("s1") });
  store.stageSubagentLine("sa-1", { k: "step", step: step("s2") });
  const long = "p".repeat(60_000); // longer than the index keeps
  store.commitSubagents([
    { id: "sa-1", description: "first", prompt: long, status: "running", background: false, startedAt: 1, steps: [step("s1"), step("s2")] },
    { id: "sa-2", description: "second", prompt: "", status: "completed", background: true, startedAt: 2, result: "ok" },
  ]);
  // Edits: a line changed, one inserted, one removed; a subagent finished and one removed; a pin's data saved.
  const next = [lines[0], { ...lines[1], text: "edited" }, line(99), lines[2], lines[4], lines[5], line(7)];
  store.saveMessages(next);
  store.commitSubagents([{ id: "sa-1", description: "first", prompt: long, status: "completed", background: false, startedAt: 1, endedAt: 9, toolCount: 2 }], new Set(["sa-1"]));
  store.saveList("pins.json", [{ id: "pin-1", component: "botling.board", size: "3x2", data: { a: 2 } }]);
}

function expectSameExports(fileDir: string, dbDir: string) {
  for (const name of EXPORT_FILES) {
    const twoX = join(fileDir, name), three = join(dbDir, name);
    expect(existsSync(three), name).toBe(existsSync(twoX));
    if (!existsSync(twoX)) continue;
    expect(readSorted(three), name).toBe(readSorted(twoX));
    // The same writer: the same bytes, too.
    expect(readFileSync(three, "utf8"), name).toBe(readFileSync(twoX, "utf8"));
  }
}

it("does not recreate a retired directory on a pending export, late commit, or startup export", async () => {
  const directory = join(dataDir, "workflow");
  const botId = "workflow";
  const store = stores.open(botId, directory);
  store.saveMessages([line(1)]);
  await stores.settled(botId);
  expect(clock.pending).toBe(1);
  exports.retire(botId);
  expect(clock.pending).toBe(0);

  store.saveMessages([line(2)]);
  await stores.settled(botId);
  await advance(500);
  expect(await exports.turnEnded(botId, directory)).toBeNull();
  expect(await exports.start([{ botId, directory }])).toEqual([]);
  expect(existsSync(directory)).toBe(false);
  expect(errors).toEqual([]);
});

it("retires only the selected store and its second head while other stores still export commits", async () => {
  const directory = join(dataDir, "workflow");
  const otherDirectory = join(dataDir, "other");
  const partnerDirectory = join(directory, "partner-codex");
  opened.set("workflow", directory);
  opened.set("workflow/partner-codex", partnerDirectory);
  opened.set("other", otherDirectory);
  const workflow = stores.open("workflow", directory);
  const partner = stores.open("workflow/partner-codex", partnerDirectory);
  const other = stores.open("other", otherDirectory);

  workflow.saveMessages([line(1)]);
  await workflow.durable();
  expect(exports.pending("workflow")).toBe(true);
  workflow.retireExports();

  for (const store of [workflow, partner, other]) store.saveMessages([line(2)]);
  await stores.durable();
  await advance(500);
  expect(existsSync(directory)).toBe(false);
  expect(readSorted(join(otherDirectory, "chat.json"))).toBe(JSON.stringify(sorted([line(2)])));
  expect([...opened.keys()]).toEqual(["other"]);
  expect(errors).toEqual([]);
});

describe("golden: exports equal what 2.x's file store writes", () => {
  it("a scripted chat (lines, displays, pins, specs, tasks, subagents, edits) exports the same files in the same place", async () => {
    const twoX = temp("botling-exports-2x-"), three = temp("botling-exports-3x-");
    script(new FileBotStore(twoX));
    script(stores.open("bot-1", three));
    await exports.turnEnded("bot-1");
    expectSameExports(twoX, three);
    expect(JSON.parse(readFileSync(join(three, "subagents.json"), "utf8")).subagents[0].prompt).toHaveLength(50_000);
  });

  it("only the newest HISTORY_LIMIT lines, like chat.json", async () => {
    const twoX = temp("botling-exports-2x-"), three = temp("botling-exports-3x-");
    const many = Array.from({ length: HISTORY_LIMIT + 25 }, (_, i) => line(1000 + i));
    new FileBotStore(twoX).saveMessages(many);
    stores.open("bot-1", three).saveMessages(many);
    await exports.turnEnded("bot-1");
    expectSameExports(twoX, three);
    expect(JSON.parse(readFileSync(join(three, "chat.json"), "utf8"))).toHaveLength(HISTORY_LIMIT);
  });

  it("a cleared chat and an emptied subagent index are written empty, like 2.x", async () => {
    const twoX = temp("botling-exports-2x-"), three = temp("botling-exports-3x-");
    for (const store of [new FileBotStore(twoX), stores.open("bot-1", three)]) {
      store.saveMessages([line(1), line(2)]);
      store.commitSubagents([{ id: "sa-1", description: "x", prompt: "", status: "completed", background: false, startedAt: 1 }]);
    }
    await exports.turnEnded("bot-1");
    for (const store of [new FileBotStore(twoX), stores.open("bot-1", three)]) {
      store.saveMessages([]);
      store.commitSubagents([]);
    }
    await exports.turnEnded("bot-1");
    expectSameExports(twoX, three);
    expect(readFileSync(join(three, "chat.json"), "utf8")).toBe("[]");
  });

  it("a part never stored writes no file (2.x writes none either)", async () => {
    const three = temp("botling-exports-3x-");
    stores.open("bot-1", three).saveMessages([line(1)]);
    const result = await exports.turnEnded("bot-1");
    expect(result?.written).toEqual(["chat.json"]);
    for (const name of ["pins.json", "subagents.json", "specs.json", "tasks.json"]) expect(existsSync(join(three, name)), name).toBe(false);
  });
});

describe("when exports are written", () => {
  it("debounced after commit: one export debounceMs after the first commit; commits in the window join it", async () => {
    const dir = temp("botling-exports-3x-"), store = stores.open("bot-1", dir);
    store.saveMessages([line(1)]);
    await stores.durable();
    expect(exports.pending("bot-1")).toBe(true);
    await advance(300);
    store.saveMessages([line(1), line(2)]);
    await stores.durable();
    expect(clock.pending).toBe(1); // joined, not restarted
    await advance(199);
    expect(existsSync(join(dir, "chat.json"))).toBe(false);
    await advance(1);
    expect(results).toEqual([{ botId: "bot-1", written: ["chat.json"] }]);
    expect(JSON.parse(readFileSync(join(dir, "chat.json"), "utf8"))).toEqual([line(1), line(2)]);
    // A later commit starts a new window.
    store.saveMessages([line(1), line(2), line(3)]);
    await stores.durable();
    expect(exports.pending("bot-1")).toBe(true);
    await advance(500);
    expect(results).toHaveLength(2);
    expect(JSON.parse(readFileSync(join(dir, "chat.json"), "utf8"))).toHaveLength(3);
  });

  it("nothing is scheduled before the commit: exports come from server.db, never from the stores' caches", async () => {
    const dir = temp("botling-exports-3x-"), store = stores.open("bot-1", dir);
    store.saveMessages([line(1)]);
    expect(exports.pending("bot-1")).toBe(false); // submitted, not committed
    // `close` exports in one piece, so this one reads server.db before the write can commit.
    const early = new BotExports({ openReader: () => server.openReader(), clock: new FakeClock() });
    early.committed("bot-1", dir);
    early.close();
    expect(existsSync(join(dir, "chat.json"))).toBe(false); // nothing committed yet
    await stores.durable();
    await advance(500);
    expect(JSON.parse(readFileSync(join(dir, "chat.json"), "utf8"))).toEqual([line(1)]);
  });

  it("a write that did not change an export does not rewrite it", async () => {
    const dir = temp("botling-exports-3x-"), store = stores.open("bot-1", dir);
    store.saveMessages([line(1)]);
    store.saveList("pins.json", [{ id: "p" }]);
    await stores.durable();
    await advance(500);
    expect(results.at(-1)?.written).toEqual(["chat.json", "pins.json"]);
    store.saveSetting("unread", 2);
    await stores.durable();
    await advance(500);
    expect(results.at(-1)?.written).toEqual([]);
  });

  it("at turn end: at once, after the bot's writes in flight committed, and the debounce timer is dropped", async () => {
    const dir = temp("botling-exports-3x-"), store = stores.open("bot-1", dir);
    store.saveMessages([line(1)]);
    await stores.durable();
    expect(clock.pending).toBe(1);
    store.saveMessages([line(1), line(2)]); // still in flight when the turn ends
    const finished = { type: "turn.finished", botId: "bot-1", turnId: "t-1", messageId: uuid(2), status: "done", text: "line 2" } as ContractEvent;
    const result = await exports.feed(finished);
    expect(result?.written).toEqual(["chat.json"]);
    expect(JSON.parse(readFileSync(join(dir, "chat.json"), "utf8"))).toEqual([line(1), line(2)]);
    expect(exports.pending("bot-1")).toBe(false);
    expect(exports.feed({ type: "turn.delta", botId: "bot-1", turnId: "t-1", messageId: uuid(2), text: "x" } as ContractEvent)).toBeNull();
  });

  it("close writes the exports still waiting for their timer", async () => {
    const dir = temp("botling-exports-3x-");
    stores.open("bot-1", dir).saveMessages([line(1)]);
    await stores.durable();
    exports.close();
    expect(JSON.parse(readFileSync(join(dir, "chat.json"), "utf8"))).toEqual([line(1)]);
  });

  it("an export that fails is reported and the next one tries again", async () => {
    const parent = temp("botling-exports-3x-"), dir = join(parent, "bot");
    writeFileSync(dir, "a file where the folder should be");
    stores.open("bot-1", dir).saveMessages([line(1)]);
    await stores.durable();
    await advance(500);
    expect(errors).toHaveLength(1);
    rmSync(dir);
    stores.open("bot-1", dir).saveMessages([line(1), line(2)]);
    await stores.durable();
    await advance(500);
    expect(JSON.parse(readFileSync(join(dir, "chat.json"), "utf8"))).toHaveLength(2);
  });
  it("dirty-part tracking skips untouched chat reads and retries a failed chat export on later commits", async () => {
    const dir = temp("botling-exports-3x-"), store = stores.open("bot-1", dir);
    store.saveMessages([line(1)]);
    store.commitSubagents([{ id: "sa-1", description: "first", prompt: "", status: "running", background: false, startedAt: 1 }]);
    await stores.durable();
    await advance(500);
    expect(results.at(-1)?.written).toEqual(["chat.json", "subagents.json"]);

    // Filtered reader only loads the requested parts.
    const reader = server.openReader();
    try {
      const partial = readCommittedRows(reader, "bot-1", new Set(["subagents.json"]));
      expect(partial.chat).toBeNull();
      expect(partial.subagents).toHaveLength(1);
    } finally { reader.close(); }

    // A subagent-only commit exports only subagents.json and leaves chat.json untouched.
    store.commitSubagents([{ id: "sa-1", description: "first", prompt: "", status: "completed", background: false, startedAt: 1, endedAt: 5 }]);
    await stores.durable();
    await advance(500);
    expect(results.at(-1)?.written).toEqual(["subagents.json"]);

    // A failed chat export remains dirty and is retried even when the next commit only writes a non-exported setting.
    const parent = temp("botling-exports-retry-"), blocked = join(parent, "bot");
    writeFileSync(blocked, "blocking file");
    const retryStore = stores.open("bot-retry", blocked);
    retryStore.saveMessages([line(10)]);
    await stores.durable();
    await advance(500);
    expect(errors).toHaveLength(1);
    rmSync(blocked);
    retryStore.saveSetting("unread", 1);
    await stores.durable();
    await advance(500);
    expect(JSON.parse(readFileSync(join(blocked, "chat.json"), "utf8"))).toEqual([line(10)]);
  });
  it("a store opened after start() repairs a damaged specs.json on its first commit", async () => {
    await close();
    await open({ wire: false });
    const dir = temp("botling-exports-after-start-");
    const seeded = stores.open("bot-late", dir);
    seeded.saveMessages([line(1)]);
    seeded.saveList("specs.json", [{ id: "spec-1", title: "Plan", body: "keep me" }]);
    await stores.durable();
    writeFileSync(join(dir, "specs.json"), ""); // emptied / damaged before the store opens

    await close();
    await open();
    // start() ran without bot-late (opened afterwards).
    expect(await exports.start([])).toEqual([]);
    const late = stores.open("bot-late", dir);
    late.saveMessages([line(1), line(2)]); // only marks chat.json dirty, not specs.json
    await stores.durable();
    await advance(500);
    expect(JSON.parse(readFileSync(join(dir, "chat.json"), "utf8"))).toEqual([line(1), line(2)]);
    expect(JSON.parse(readFileSync(join(dir, "specs.json"), "utf8"))).toEqual([{ id: "spec-1", title: "Plan", body: "keep me" }]);
  });

  it("when start() throws while reading server.db, all files stay dirty and repair on the next commit", async () => {
    await close();
    await open({ wire: false });
    const dir = temp("botling-exports-throw-start-");
    const seeded = stores.open("bot-1", dir);
    seeded.saveMessages([line(1)]);
    seeded.saveList("specs.json", [{ id: "spec-1", title: "Plan" }]);
    await stores.durable();
    writeFileSync(join(dir, "specs.json"), ""); // damaged on disk

    let readerCalls = 0;
    const flakyErrors: unknown[] = [];
    const flaky = new BotExports({
      openReader: () => {
        readerCalls += 1;
        if (readerCalls === 1) throw new Error("transient read failure");
        return server.openReader();
      },
      clock,
      onError: (_botId, error) => flakyErrors.push(error),
    });
    try {
      expect(await flaky.start([{ botId: "bot-1", directory: dir }])).toEqual([]);
      expect(flakyErrors).toHaveLength(1);
      expect(readFileSync(join(dir, "specs.json"), "utf8")).toBe("");
      // Next commit touches only a non-exported setting (part = null), yet every file is still dirty and gets repaired.
      flaky.committed("bot-1", dir, null);
      clock.advance(500);
      await flaky.idle();
      expect(JSON.parse(readFileSync(join(dir, "chat.json"), "utf8"))).toEqual([line(1)]);
      expect(JSON.parse(readFileSync(join(dir, "specs.json"), "utf8"))).toEqual([{ id: "spec-1", title: "Plan" }]);
    } finally { flaky.close(); }
  });

  it("changing a bot's folder marks every export file dirty, and committed() without a part marks every file dirty", async () => {
    const dir1 = temp("botling-exports-dir1-"), dir2 = temp("botling-exports-dir2-");
    const store = stores.open("bot-1", dir1);
    store.saveMessages([line(1)]);
    store.saveList("pins.json", [{ id: "p1" }]);
    await stores.durable();
    await advance(500);
    expect(results.at(-1)?.written).toEqual(["chat.json", "pins.json"]);

    // Folder change with part = null must still mark all files dirty and export them to the new folder.
    exports.committed("bot-1", dir2, null);
    await advance(500);
    expect(JSON.parse(readFileSync(join(dir2, "chat.json"), "utf8"))).toEqual([line(1)]);
    expect(JSON.parse(readFileSync(join(dir2, "pins.json"), "utf8"))).toEqual([{ id: "p1" }]);

    // Write directly via an unwired store so exports does not see a part, then notify committed() with part omitted.
    const unwired = new DbBotStores(server);
    try {
      unwired.open("bot-1", dir2).saveMessages([line(1), line(2)]);
      await unwired.durable();
    } finally { await unwired.close(); }
    exports.committed("bot-1", dir2);
    await advance(500);
    expect(JSON.parse(readFileSync(join(dir2, "chat.json"), "utf8"))).toEqual([line(1), line(2)]);
  });
});

describe("while a turn runs", () => {
  const started = (turnId: string, head = "claude") => ({ type: "turn.started", botId: "bot-1", turnId, messageId: uuid(2), head }) as ContractEvent;
  const finished = (turnId: string) => ({ type: "turn.finished", botId: "bot-1", turnId, messageId: uuid(2), status: "done", text: "" }) as ContractEvent;
  const texts = (dir: string) => (JSON.parse(readFileSync(join(dir, "chat.json"), "utf8")) as ChatRecord[]).length;

  /** A turn under way whose first line is already exported (in the short window). */
  async function midTurn() {
    const dir = temp("botling-exports-turn-"), store = stores.open("bot-1", dir);
    expect(exports.feed(started("t-1"))).toBeNull();
    const save = async (n: number) => { store.saveMessages(Array.from({ length: n }, (_, i) => line(i + 1))); await stores.durable(); };
    await save(1);
    await advance(500);
    expect(texts(dir)).toBe(1);
    return { dir, save };
  }

  it("the turn's first commit keeps the short window; later ones join a 5 s window", async () => {
    const { dir, save } = await midTurn();
    await save(2);
    await advance(4_000);
    await save(3);
    await advance(999);
    expect(texts(dir)).toBe(1);
    await advance(1);
    expect(texts(dir)).toBe(3);
    expect(results).toHaveLength(2);
  });

  it("the turn's end writes the last content at once, and the next window is short again", async () => {
    const { dir, save } = await midTurn();
    await save(2);
    await exports.feed(finished("t-1"));
    expect(texts(dir)).toBe(2);
    expect(clock.pending).toBe(0);
    await save(3);
    await advance(500);
    expect(texts(dir)).toBe(3);
  });

  it("the turn's end writes a second head's store too", async () => {
    const partner = join(temp("botling-exports-turn-"), "partner-codex");
    const store = stores.open("bot-1/partner-codex", partner);
    exports.feed(started("t-1", "codex"));
    store.saveMessages([line(1)]);
    await stores.durable();
    await advance(500);
    expect(existsSync(join(partner, "chat.json"))).toBe(false); // mid-turn: the long window
    await exports.feed(finished("t-1"));
    await vi.waitFor(() => expect(texts(partner)).toBe(1));
  });

  it("a turn that ended unheard is replaced by the head's next one", async () => {
    const { dir, save } = await midTurn();
    exports.feed(started("t-2"));
    await save(2); // the new turn's first commit
    await advance(500);
    await exports.feed(finished("t-2"));
    await save(3);
    await advance(500);
    expect(texts(dir)).toBe(3);
  });

  it("another head's turn still running keeps the long window", async () => {
    const { dir, save } = await midTurn();
    exports.feed(started("t-2", "codex"));
    await save(2);
    await advance(500);
    await exports.feed(finished("t-2"));
    await save(3);
    await advance(500);
    expect(texts(dir)).toBe(2);
    await advance(4_500);
    expect(texts(dir)).toBe(3);
  });

  it("a component's saved data is written in the short window, also when a long one is already waiting", async () => {
    const { dir, save } = await midTurn();
    const saving: string[] = [];
    const engine = new BotlingdEngine({ run: async () => null } as unknown as TurnEngine, { componentSaving: (botId) => { saving.push(botId); exports.hurry(botId); } });
    await save(2);
    await engine.run({ type: "component.save", botId: "bot-1", messageId: uuid(2), index: 0, data: "{}" });
    expect(saving).toEqual(["bot-1"]);
    await advance(500);
    expect(texts(dir)).toBe(2);
    await save(3); // the save's own commit
    await advance(500);
    expect(texts(dir)).toBe(3);
  });

  it("close writes what waits in a long window", async () => {
    const { dir, save } = await midTurn();
    await save(2);
    exports.close();
    expect(texts(dir)).toBe(2);
  });

  it("a mid-turn export that failed is written at the turn's end", async () => {
    const { dir, save } = await midTurn();
    rmSync(dir, { recursive: true });
    writeFileSync(dir, "a file where the folder should be");
    await save(2);
    await advance(5_000);
    expect(errors).toHaveLength(1);
    rmSync(dir);
    await exports.feed(finished("t-1"));
    expect(texts(dir)).toBe(2);
  });

  it("close tries an export that failed again, with no timer waiting", async () => {
    const { dir, save } = await midTurn();
    rmSync(dir, { recursive: true });
    writeFileSync(dir, "a file where the folder should be");
    await save(2);
    await advance(5_000);
    expect(errors).toHaveLength(1);
    expect(clock.pending).toBe(0);
    rmSync(dir);
    exports.close();
    expect(texts(dir)).toBe(2);
  });
});

it("a job over 50 ms writes one perf line; a faster one, or no log, writes none", () => {
  const lines: string[] = [];
  const unset = setSlowPerfLog((text) => lines.push(text));
  slowPerf("export", performance.now() - 10);
  slowPerf("export", performance.now() - 80, { botId: "bot-1" });
  unset();
  slowPerf("export", performance.now() - 80);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/^perf slow \{"what":"export","durationMs":\d+,"botId":"bot-1","atMs":[\d.]+\}$/);
});

describe("at start: stale exports are rewritten", () => {
  it("rewrites missing, older, hand-edited or broken files and leaves current ones alone", async () => {
    await close();
    await open({ wire: false }); // writes without exports, as if botlingd stopped before exporting
    const dir = temp("botling-exports-3x-"), store = stores.open("bot-1", dir);
    store.saveMessages([line(1), line(2)]);
    store.saveList("pins.json", [{ id: "p", data: 1 }]);
    store.saveList("specs.json", [{ id: "s" }]);
    store.commitSubagents([{ id: "sa-1", description: "x", prompt: "", status: "completed", background: false, startedAt: 1 }]);
    await stores.durable();
    writeFileSync(join(dir, "chat.json"), JSON.stringify([line(1)])); // older
    writeFileSync(join(dir, "pins.json"), JSON.stringify([{ id: "p", data: 1 }])); // current
    writeFileSync(join(dir, "subagents.json"), "{ broken"); // unreadable
    // specs.json missing
    const twoX = temp("botling-exports-2x-");
    const reference = new FileBotStore(twoX);
    reference.saveMessages([line(1), line(2)]);
    reference.saveList("pins.json", [{ id: "p", data: 1 }]);
    reference.saveList("specs.json", [{ id: "s" }]);
    reference.commitSubagents([{ id: "sa-1", description: "x", prompt: "", status: "completed", background: false, startedAt: 1 }]);

    const fresh = new BotExports({ openReader: () => server.openReader(), clock });
    try {
      const started = await fresh.start([{ botId: "bot-1", directory: dir }]);
      expect(started).toEqual([{ botId: "bot-1", written: ["chat.json", "subagents.json", "specs.json"] }]);
      expectSameExports(twoX, dir);
      // A second start finds everything current.
      expect(await fresh.start([{ botId: "bot-1", directory: dir }])).toEqual([{ botId: "bot-1", written: [] }]);
      expect(clock.pending).toBe(0); // at start: written at once, no timer
    } finally { fresh.close(); }
  });

  /** Two bots with one line each, committed, and a second exporter that knows nothing about their files. */
  async function twoBots() {
    await close();
    await open({ wire: false });
    const bots = ["bot-1", "bot-2"].map((botId) => ({ botId, directory: temp("botling-exports-start-") }));
    for (const { botId, directory } of bots) stores.open(botId, directory).saveMessages([line(1)]);
    await stores.durable();
    return bots;
  }

  it("gives the event loop a turn between two exports, however small", async () => {
    const bots = await twoBots();
    const events: string[] = [];
    let ticking = true;
    const tick = () => { events.push("turn"); if (ticking) setImmediate(tick); };
    // Never gives a turn inside an export: what is seen between the two is the turn before the second one starts.
    const own = new BotExports({ openReader: () => server.openReader(), clock, sliceMs: Infinity, onExported: ({ botId }) => events.push(botId) });
    const between = () => events.slice(events.indexOf("bot-1"), events.indexOf("bot-2"));
    try {
      setImmediate(tick);
      for (const { botId, directory } of bots) own.committed(botId, directory);
      clock.advance(500); // both timers fire at once
      await own.idle();
      expect(events.filter((event) => event !== "turn")).toEqual(["bot-1", "bot-2"]);
      expect(between()).toContain("turn");
      events.length = 0;
      expect((await own.start(bots)).map((result) => result.botId)).toEqual(["bot-1", "bot-2"]);
      expect(between()).toContain("turn");
    } finally { ticking = false; own.close(); }
  });

  it("closed during the first bot, start() stops without an error and that bot's files are written", async () => {
    const bots = await twoBots();
    const done = exports.start(bots);
    exports.close();
    expect(JSON.parse(readFileSync(join(bots[0]!.directory, "chat.json"), "utf8"))).toEqual([line(1)]);
    expect(await done).toEqual([]);
    expect(existsSync(join(bots[1]!.directory, "chat.json"))).toBe(false);
    expect(errors).toEqual([]);
  });

  it("one bot failing at start does not stop the others, and close tries it again", async () => {
    const bots = await twoBots();
    const blocked = join(bots[0]!.directory, "chat.json");
    mkdirSync(blocked); // a folder where the file goes: the write fails
    expect((await exports.start(bots)).map((result) => result.botId)).toEqual(["bot-2"]);
    expect(errors).toHaveLength(1);
    rmSync(blocked, { recursive: true });
    exports.close();
    expect(JSON.parse(readFileSync(blocked, "utf8"))).toEqual([line(1)]);
  });

  // A stop waits for the start-up work (`afterListen`), so startContent must not be done before the exports are.
  it("startContent is done only when the exports are", async () => {
    let exported!: () => void, asked!: () => void;
    const started = new Promise<void>((resolve) => { asked = resolve; });
    const stage = {
      log: () => undefined, later: makeLater(), opened: new Map(), pendingBotWrites: new Map(),
      core: { plugins: { registry: { plugins: [] } } },
      runtime: { scope: { submit: async () => undefined } },
      feeds: {}, pluginHashCache: { statSignature: () => null }, readInstalledPlugins: () => [],
      exports: { start: () => new Promise<void>((resolve) => { exported = resolve; asked(); }) },
    };
    const lifetime = { acquire: (_stage: string, make: Effect.Effect<NodeJS.Timeout>) => Effect.map(make, (timer) => clearInterval(timer)) };
    let done = false;
    const running = runPromise(startContent(stage as never, lifetime as never)).then(() => { done = true; });
    await started;
    await new Promise((next) => setImmediate(next));
    expect(done).toBe(false);
    exported();
    await running;
    expect(done).toBe(true);
  });

  it("a file with the same content in other formatting is left as it is", async () => {
    const [bot] = await twoBots();
    const file = join(bot!.directory, "chat.json"), pretty = JSON.stringify([line(1)], null, 2);
    writeFileSync(file, pretty);
    expect(await exports.start([bot!])).toEqual([{ botId: "bot-1", written: [] }]);
    expect(readFileSync(file, "utf8")).toBe(pretty);
  });

  it("the files are never read back: a hand edit changes nothing stored and the next export replaces it", async () => {
    const dir = temp("botling-exports-3x-"), store = stores.open("bot-1", dir);
    store.saveMessages([line(1)]);
    await exports.turnEnded("bot-1");
    writeFileSync(join(dir, "chat.json"), JSON.stringify([line(50)]));
    await close();
    await open();
    const again = stores.open("bot-1", dir);
    expect(again.loadMessages().records).toEqual([line(1)]);
    again.saveMessages([line(1), line(2)]);
    await exports.turnEnded("bot-1");
    expect(JSON.parse(readFileSync(join(dir, "chat.json"), "utf8"))).toEqual([line(1), line(2)]);
  });
});

describe("an export done in slices", () => {
  /** An exporter that gives the event loop a turn at every step, over the same store. */
  async function sliced(lines = 4) {
    await close();
    await open({ wire: false });
    const dir = temp("botling-exports-sliced-"), store = stores.open("bot-1", dir);
    const chat = (tag: string) => Array.from({ length: lines }, (_, i) => line(i + 1, { text: `${tag} ${i}` }));
    store.saveMessages(chat("old"));
    await stores.durable();
    const written: string[][] = [];
    let opened = 0;
    const own = new BotExports({
      openReader: () => { opened++; return server.openReader(); }, clock, sliceMs: 0,
      onError: (_botId, error) => errors.push(error),
      onExported: (result) => written.push(result.written),
    });
    own.committed("bot-1", dir);
    const file = join(dir, "chat.json");
    const read = () => (JSON.parse(readFileSync(file, "utf8")) as Array<{ text: string }>)[0]!.text;
    const save = async (tag: string) => { store.saveMessages(chat(tag)); await stores.durable(); own.committed("bot-1", dir, "chat.json"); };
    const turns = async (count: number) => { for (let i = 0; i < count; i++) await new Promise((next) => setImmediate(next)); };
    return { dir, file, own, written, read, save, turns, store, opens: () => opened };
  }

  /** `sliced`, with specs.json too and everything exported once: from here on a commit marks its own file only. */
  async function exported() {
    const made = await sliced();
    made.store.saveList("specs.json", [{ id: "s" }]);
    await stores.durable();
    await made.own.turnEnded("bot-1");
    return { ...made, specs: join(made.dir, "specs.json") };
  }

  /** Lets promises run and no turn of the event loop: an export asked for is then in the turn before it starts. */
  const toTurnBefore = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

  it("writes the bytes the 2.x store writes when the file takes many pieces", async () => {
    const twoX = temp("botling-exports-2x-"), three = temp("botling-exports-3x-");
    const long = Array.from({ length: 40 }, (_, i) => line(i + 1, { text: `${"匯出 🙂 \"quoted\"\n".repeat(700)}${i}` }));
    new FileBotStore(twoX).saveMessages(long);
    stores.open("bot-1", three).saveMessages(long);
    await exports.turnEnded("bot-1");
    expectSameExports(twoX, three);
  });

  it("gives the event loop turns, and turnEnded resolves only when the file is there", async () => {
    const { file, own, turns } = await sliced();
    let done = false, seen = 0;
    const ended = own.turnEnded("bot-1").then(() => { done = true; });
    for (; !done && seen < 1_000; seen++) await turns(1);
    await ended;
    expect(seen).toBeGreaterThan(3);
    expect(existsSync(file)).toBe(true);
    own.close();
  });

  it("a commit while an export is under way is exported after it, never beside or before it", async () => {
    const { own, written, read, save, turns, file } = await sliced();
    const first = own.turnEnded("bot-1");
    await turns(4); // read, not yet written
    expect(existsSync(file)).toBe(false);
    await save("new");
    const second = own.turnEnded("bot-1");
    expect((await first)?.written).toEqual(["chat.json"]);
    expect(written).toHaveLength(1); // the second had not finished before the first
    expect((await second)?.written).toEqual(["chat.json"]);
    expect(read()).toBe("new 0");
    own.close();
  });

  it("requests made while one waits for its turn join it", async () => {
    const { own, written } = await sliced();
    await Promise.all([own.turnEnded("bot-1"), own.turnEnded("bot-1"), own.turnEnded("bot-1")]);
    expect(written).toHaveLength(1);
    own.close();
  });

  it("close writes what is under way at once, and the export it overtook writes nothing more", async () => {
    const { dir, file, own, read, turns, opens } = await sliced();
    const ended = own.turnEnded("bot-1");
    await turns(4);
    expect(opens()).toBe(1); // read
    expect(existsSync(file)).toBe(false);
    own.close();
    expect(read()).toBe("old 0"); // on disk when close returns
    writeFileSync(file, "after close");
    expect(await ended).toBeNull();
    await own.idle();
    expect(readFileSync(file, "utf8")).toBe("after close");
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("close writes an export still waiting for its turn, and no read connection is opened after it", async () => {
    const { own, read, turns, opens } = await sliced();
    const ended = own.turnEnded("bot-1");
    await toTurnBefore();
    expect(opens()).toBe(0); // asked for, not started
    own.close();
    expect(read()).toBe("old 0");
    expect(await ended).toBeNull();
    await turns(3);
    expect(opens()).toBe(1); // `close`'s own
    expect(errors).toEqual([]);
  });

  it("a bot retired while its export waits is neither read nor written", async () => {
    const { file, own, written, opens } = await sliced();
    const ended = own.turnEnded("bot-1");
    await toTurnBefore();
    own.retire("bot-1");
    expect(await ended).toBeNull();
    expect(opens()).toBe(0);
    expect(written).toEqual([]);
    expect(existsSync(file)).toBe(false);
    own.close();
  });

  it("close writes the file a dirty-only export under way had read and not yet written", async () => {
    const { own, read, save, turns } = await exported();
    await save("new");
    const ended = own.turnEnded("bot-1");
    await turns(4); // read, not yet written
    expect(read()).toBe("old 0");
    own.close(); // nothing was committed since that read
    expect(read()).toBe("new 0");
    expect(await ended).toBeNull();
  });

  it("start() joining a dirty-only export that waits makes it compare every file", async () => {
    const { dir, own, written, save, specs } = await exported();
    writeFileSync(specs, "damaged");
    await save("new");
    const ended = own.turnEnded("bot-1");
    await toTurnBefore();
    const results = await own.start([{ botId: "bot-1", directory: dir }]);
    expect(results).toEqual([{ botId: "bot-1", written: ["chat.json", "specs.json"] }]);
    expect(await ended).toEqual(results[0]);
    expect(written).toHaveLength(2); // the first export, then this one
    expect(readFileSync(specs, "utf8")).toBe('[{"id":"s"}]');
    own.close();
  });

  it("close while a full export waits writes every file, not only the marked ones", async () => {
    const { dir, own, save, specs } = await exported();
    await save("new"); // marks chat.json only
    writeFileSync(specs, "damaged");
    const started = own.start([{ botId: "bot-1", directory: dir }]);
    await toTurnBefore();
    own.close();
    expect(readFileSync(specs, "utf8")).toBe('[{"id":"s"}]');
    expect(await started).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("a file with extra content at its end is not up to date", async () => {
    const { dir, file, own } = await sliced();
    await own.turnEnded("bot-1");
    const good = readFileSync(file, "utf8");
    writeFileSync(file, `${good}x`);
    await own.start([{ botId: "bot-1", directory: dir }]);
    expect(readFileSync(file, "utf8")).toBe(good);
    own.close();
  });

  it("a write that fails leaves no temp file behind", async () => {
    const { dir, file, own } = await sliced();
    mkdirSync(file, { recursive: true }); // a folder where the file goes: the rename fails
    expect(await own.turnEnded("bot-1")).toBeNull();
    expect(errors).toHaveLength(1);
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    rmSync(file, { recursive: true });
    own.close();
  });

  it("a bot retired while its export is under way gets no file", async () => {
    const { dir, own, turns, opens } = await sliced();
    const ended = own.turnEnded("bot-1");
    await turns(4);
    expect(opens()).toBe(1); // read
    own.retire("bot-1");
    rmSync(dir, { recursive: true, force: true });
    expect(await ended).toBeNull();
    expect(existsSync(dir)).toBe(false);
    own.close();
  });

  it("a slow export's log line says it ran on the main thread, and its longest stretch", async () => {
    const { own } = await sliced();
    const lines: string[] = [];
    const unset = setSlowPerfLog((text) => lines.push(text));
    let at = performance.now();
    const spy = vi.spyOn(performance, "now").mockImplementation(() => at += 30);
    try { await own.turnEnded("bot-1"); } finally { spy.mockRestore(); unset(); }
    const entry = JSON.parse(lines.find((text) => text.includes('"export"'))!.slice("perf slow ".length)) as Record<string, unknown>;
    expect(entry).toMatchObject({ what: "export", botId: "bot-1", thread: "main", longestMs: 30 });
    own.close();
  });
});
