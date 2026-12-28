// BotSubagentRows, BotRoutines, BotTasks and BotViews each take a narrow host interface declared in their own file
// (`SubagentRowsHost`, `RoutinesHost`, `TasksHost`, `ViewsHost`), not the whole `Bot`. Each test builds the collaborator over a
// small typed fake host and exercises one behavior: proof the interface is enough. The shared BotContext is a stand-in with
// only the members the behavior reads.
import { describe, expect, it } from "vitest";
import { ContractError } from "../../src/contract";
import { backgroundTask } from "../../src/core/background-tasks";
import { Conductor, readHeads } from "../../src/core/heads";
import { BotContext } from "../../src/core/bot/context";
import { BotRoutines, type RoutinesHost } from "../../src/core/bot/bot-routines";
import { BotSubagentRows, type SubagentRowsHost } from "../../src/core/bot/subagent-rows";
import { BotTasks, type TasksHost } from "../../src/core/bot/tasks";
import { BotViews, type ViewsHost } from "../../src/core/bot/views";
import type { ChatRecord } from "../../src/core/store/records";
import { SubagentBook } from "../../src/core/subagents";

/** A BotContext with only the given members (own properties shadow the real getters, which would reach a `Bot`). */
function ctxWith(parts: Record<string, unknown>): BotContext {
  return Object.create(BotContext.prototype, Object.fromEntries(Object.entries(parts).map(([key, value]) => [key, { value }])));
}

const line = (over: Partial<ChatRecord> = {}): ChatRecord => ({ id: "m1", role: "bot", text: "Hi", date: 0, ...over });

describe("BotSubagentRows over a SubagentRowsHost", () => {
  function rows(head: SubagentRowsHost["head"]) {
    const notes: string[] = [];
    let updates = 0;
    const host: SubagentRowsHost = {
      records: [],
      readOnly: false,
      shuttingDown: false,
      head,
      delivery: { queueNote: (note) => { notes.push(note); } },
      recordsBook: { lastRows: "" },
      subagentRowBook: { subagentRows: () => [] },
      updated: () => { updates += 1; },
    };
    return { book: new BotSubagentRows(host, ctxWith({ options: {} })), host, notes, updates: () => updates };
  }

  it("queueNote reaches the host's delivery only while its head is awake", () => {
    const awake = rows({ running: true });
    awake.book.queueNote("for later");
    expect(awake.notes).toEqual(["for later"]);
    const asleep = rows({ running: false });
    asleep.book.queueNote("dropped");
    rows(null).book.queueNote("dropped too");
    expect(asleep.notes).toEqual([]);
  });

  it("rowsChanged tells the windows once for the same rows, and again when forced", () => {
    const { book, host, updates } = rows(null);
    book.rowsChanged();
    expect(host.recordsBook.lastRows).toBe("[]");
    expect(updates()).toBe(1);
    book.rowsChanged();
    expect(updates()).toBe(1);
    book.rowsChanged(true);
    expect(updates()).toBe(2);
  });

  it("results and files come from the host's chat records", () => {
    const { book, host } = rows(null);
    (host.records as ChatRecord[]).push(line({ text: "See [Docs](https://example.com/a)" }));
    expect(book.results().map((result) => result.url)).toEqual(["https://example.com/a"]);
  });
});

describe("BotRoutines over a RoutinesHost", () => {
  function routines(over: Partial<RoutinesHost> = {}) {
    const added: ChatRecord[] = [];
    const woke: { text: string; options: unknown }[] = [];
    const dispatched: string[] = [];
    const saved: [string, unknown][] = [];
    const logs: string[] = [];
    const host: RoutinesHost = {
      readOnly: false,
      problem: null,
      shuttingDown: false,
      notice() {},
      waitingTask: () => null,
      add: (record) => { added.push(record); },
      deliverTo: () => { throw new Error("not used here"); },
      waitingWorker: () => "gone", waitingWorkers: () => [], wakeWorker: async () => "gone", endWorkerWait: async () => false, workerWaitChecked() {}, workers: { workerJobFull: () => false },
      group: { prepareDelivery: (_head, text, _user, options) => { woke.push({ text, options }); return () => { dispatched.push(text); }; } },
      ...over,
    };
    const ctx = ctxWith({
      options: { ledger: { record() {}, forget() {} } },
      store: { saveSetting: (key: string, value: unknown) => { saved.push([key, JSON.parse(JSON.stringify(value))]); } },
      engine: "claude",
      // A routine with no head of its own wakes the main head the user chose (e2ecaedd7: `resolvePrimary` over the owner).
      owner: { headsSettings: { engines: ["claude"], answerWith: null }, group: { appPrimary: () => null } },
      id: "bot-1",
      profile: { folder: "/nowhere/botling-cb1-routines" },
      log: (text: string) => logs.push(text),
    });
    const book = new BotRoutines(host, ctx);
    book.routinesChanged = () => {};
    return { book, added, woke, dispatched, saved, logs };
  }

  it("changeRoutine is refused with the host's own problem text when it holds no schedule store", () => {
    const { book } = routines({ problem: "The folder is gone." });
    expect(() => book.changeRoutine({})).toThrowError(new ContractError("conflict", "The folder is gone."));
  });

  it("a failing watch wakes the bot once through the host's group, with a divider line, and keeps its state", async () => {
    const { book, added, woke, dispatched, saved } = routines();
    await book.startWatch("cron:1", { id: "1", task: "Check disk" } as never, "true");
    expect(woke).toHaveLength(1);
    expect(woke[0]?.options).toEqual({ origin: "app", routine: true });
    expect(added.map((record) => record.role)).toEqual(["divider"]);
    expect(dispatched).toHaveLength(1);
    expect(saved.map(([key]) => key)).toEqual(["routineWatches"]);
  });

  it("a watch that ends while the host is shutting down changes nothing", async () => {
    const { book, added, woke, saved } = routines({ shuttingDown: true });
    await book.startWatch("cron:1", { id: "1", task: "Check disk" } as never, "true");
    expect([added.length, woke.length, saved.length]).toEqual([0, 0, 0]);
  });
});

describe("BotTasks over a TasksHost", () => {
  function tasks(records: ChatRecord[], over: Partial<TasksHost> = {}) {
    const changed: ChatRecord[] = [];
    const host: TasksHost = {
      records,
      turn: null,
      session: { sessionId: "ABC" },
      managedPending: false,
      outage: null,
      steered: new Map(),
      changed: (record) => { changed.push(record); },
      checkSettingsHold() {},
      subagents: new SubagentBook(),
      engine: "claude",
      recordsBook: { ownRecords: records },
      ...over,
    };
    // No second argument: the host's own `subagents` and `engine` stand in for the shared context.
    return { book: new BotTasks(host), changed };
  }

  it("reports own work running from the host's flags and its records' background tasks", () => {
    expect(tasks([]).book.ownWorkRunning).toBe(false);
    expect(tasks([], { managedPending: true }).book.ownWorkRunning).toBe(true);
    const running = line({ backgroundTasks: [backgroundTask("t1", "command", "Build", undefined)] });
    expect(tasks([running]).book.ownWorkRunning).toBe(true);
  });

  it("findTask and stopTasks work on the host's records and tell the host which lines changed", () => {
    const record = line({ backgroundTasks: [backgroundTask("t1", "command", "Build", undefined)] });
    const { book, changed } = tasks([record]);
    expect(book.findTask("t1")?.title).toBe("Build");
    book.stopTasks();
    expect(changed).toEqual([record]);
    expect(book.findTask("t1")?.status).toBe("stopped");
  });
});

describe("BotViews over a ViewsHost", () => {
  function views(over: Partial<ViewsHost> = {}) {
    const host: ViewsHost = {
      records: [],
      problem: null,
      head: null,
      switching: false,
      tidying: false,
      turn: null,
      headsSettings: readHeads(undefined, "claude"),
      conductor: new Conductor(readHeads(undefined, "claude")),
      rounds: null,
      components: null,
      changed() {},
      messageView: () => { throw new Error("not used here"); },
      subagentChanged() {},
      recordsBook: { unread: 0 },
      routines: { routineStorePath: null },
      subagentRowBook: { subagentRows: () => [] },
      group: { appPrimary: () => null },
      workers: { resumeRunOf: () => null },
      ...over,
    };
    return new BotViews(host, ctxWith({ options: {} }));
  }

  it("phase follows the host: switching, tidying, awake, asleep", () => {
    expect(views({ switching: true }).phase).toBe("switching");
    expect(views({ tidying: true }).phase).toBe("tidying");
    expect(views({ head: { running: true } }).phase).toBe("awake");
    expect(views({ head: { running: false } }).phase).toBe("asleep");
    expect(views().phase).toBe("asleep");
  });
});
