// What the app tells a chat about one head's line goes to that head, not always the primary (the user, 2026-12-15:
// 「主要的回復明明就是 claude 為什麼我回報問題的時後是 codex ??」; audit .bot/artifacts/prompt-conflicts/report.md §C):
// C1 a "not right" report goes to the head that wrote the flagged reply; C2 a routines.cron line wakes the head that wrote
// it (old lines: the primary); C3 the answer, no answer and follow-ups of a bot's @ go to the head that wrote the @;
// C4 Maintainer's answer to a component ask goes to the head that asked. Each falls back to the primary when the chat
// does not have that head (`BotRecords.headOr`, as `server/bad-chart.ts` picks the head that drew a chart). "The primary" is
// the main head the user chose (`resolvePrimary`: answerWith, then the app's default), never merely the head the bot was
// created with (the user, 2026-12-15: 「問題是在 codex 甚至不是 main head 吧。早就換人了」).
import { describe, expect, it, vi } from "vitest";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BotContext } from "../../src/core/bot/context";
import { Bot as BotClass } from "../../src/core/bot";
import { BotGroup } from "../../src/core/bot/group";
import { BotGuests, type GuestHead, type GuestsHost } from "../../src/core/bot/guests";
import type { Turn } from "../../src/core/bot/types";
import { ReplyText } from "../../src/core/agent/stream";
import { BotRecords, type RecordsHost } from "../../src/core/bot/records";
import { BotRoutines, fromRoutineEngines, type RoutinesHost } from "../../src/core/bot/bot-routines";
import { CoreWatch, type WatchHost } from "../../src/core/server/watch";
import { Core } from "../../src/core/server";
import type { Bot, GuestAnswer } from "../../src/core/bot";
import { MaintainerDesk } from "../../src/core/maintainer";
import { ComponentLibrary } from "../../src/core/components/library";
import { parseRoutine } from "../../src/core/routines";
import { saveProjectRow } from "../../src/core/projects";
import { toSwiftDate, type ChatRecord } from "../../src/core/store/records";
import { CallInWorkBook, type CallInWork } from "../../src/core/call-in-work";
import { tempDir } from "../helpers";
import { botInternals, fake } from "../helpers/typed-fakes";

/** A BotContext with only the given members (own properties shadow the real getters, which would reach a `Bot`). */
function ctxWith(parts: Record<string, unknown>): BotContext {
  return Object.create(BotContext.prototype, Object.fromEntries(Object.entries(parts).map(([key, value]) => [key, { value }])));
}

/** The owner Bot a collaborator reads the main head from: its heads, the one the user chose (`answerWith`), no app default. */
const ownerWith = (engines: string[], answerWith: string) => ({ headsSettings: { engines, answerWith }, group: { appPrimary: () => null } });

/**
 * A chat whose bot was created with `primary`, whose heads are `heads` and whose main head the user chose is `main` (by
 * default the created one): its records book and the heads its turns went to.
 */
function chat(primary: string, heads: string[], main = primary) {
  const delivered: string[] = [];
  const lines: ChatRecord[] = [];
  const host: RecordsHost = {
    shuttingDown: false, questions: { refuseIfClosed() {} }, emit() {}, updated() {},
    deliverTo(head) { delivered.push(head); return { id: `turn-${delivered.length}`, messageId: "reply" }; },
  };
  const book = new BotRecords(host, ctxWith({ options: {}, engine: primary, profile: { name: "botling" }, members: heads.map((engine) => ({ engine })), owner: ownerWith(heads, main) }));
  book.add = (record: ChatRecord) => { lines.push(record); };
  return { book, delivered, lines };
}

describe("BotRecords.appMessage and relay go to the head named (the shared mechanism)", () => {
  it("names a head the chat has: that head; one it does not have, or none: the primary", () => {
    const two = chat("codex", ["codex", "claude"]);
    two.book.appMessage("for claude", "claude");
    two.book.appMessage("for nobody in particular");
    two.book.appMessage("for agy, which this chat lacks", "agy");
    two.book.relay("handed to claude", { engine: "claude" });
    two.book.relay("handed to the primary");
    expect(two.delivered).toEqual(["claude", "codex", "codex", "claude", "codex"]);
  });

  it("the fallback is the main head the user chose (claude), not the head the bot was created with (codex)", () => {
    const moved = chat("codex", ["codex", "claude"], "claude");
    moved.book.appMessage("no head named");
    moved.book.appMessage("a head it lacks", "agy");
    moved.book.relay("handed over, no head named");
    expect(moved.delivered).toEqual(["claude", "claude", "claude"]);
  });

  it("a partner head's relay and appMessage hand the head they name on to the primary Bot", () => {
    const forwarded: unknown[] = [];
    const primary = {
      relay(text: string, options: { engine?: string | null }) { forwarded.push(["relay", text, options.engine]); return { messageId: "m", turnId: "t" }; },
      appMessage(text: string, engine?: string | null) { forwarded.push(["appMessage", text, engine]); return "t"; },
    };
    const host: RecordsHost = { shuttingDown: false, questions: { refuseIfClosed() {} }, emit() {}, updated() {}, deliverTo() { throw new Error("a partner hands it on"); } };
    const partner = new BotRecords(host, ctxWith({ options: { primary }, engine: "claude", profile: { name: "botling" }, members: [] }));
    partner.relay("report", { engine: "claude" });
    partner.appMessage("note", "agy");
    expect(forwarded).toEqual([["relay", "report", "claude"], ["appMessage", "note", "agy"]]);
  });

  it("Bot.appMessage hands the head it names to its records book", () => {
    const seen: unknown[] = [];
    const bot = { recordsBook: { appMessage: (text: string, engine?: string | null) => { seen.push([text, engine]); return "t"; } } };
    expect(BotClass.prototype.appMessage.call(bot as unknown as BotClass, "wake", "codex")).toBe("t");
    expect(seen).toEqual([["wake", "codex"]]);
  });

  it("a turn the server replays after a restart with no head named goes to the main head (claude), not the created one (codex)", () => {
    const delivered: string[] = [];
    const group = {
      options: {}, refuseIfClosed() {}, headsSettings: { engines: ["codex", "claude"], answerWith: "claude" }, appPrimary: () => null,
      deliverTo(head: string) { delivered.push(head); return { id: "t", done: Promise.resolve("done") }; },
    };
    BotGroup.prototype.startPresetTurn.call(group as unknown as BotGroup, { ids: { turnId: "t", messageId: "m" } as never, words: "Daily summary", userId: null, origin: "app", routine: true });
    BotGroup.prototype.startPresetTurn.call(group as unknown as BotGroup, { ids: { turnId: "t2", messageId: "m2" } as never, words: "for codex", userId: null, origin: "app", engine: "codex" });
    expect(delivered).toEqual(["claude", "codex"]);
  });
});

describe("C1: a flagged reply's report goes to the head that wrote it", () => {
  function report(developerHeads: string[], { main = "codex", engine = "claude" as string | null } = {}) {
    const dataDir = tempDir("route-head-feedback");
    const developer = chat("codex", developerHeads, main);
    const watch = new CoreWatch({ options: { dataDir }, bot: () => null } as unknown as WatchHost);
    watch.developerProject = () => ({ relay: developer.book.relay.bind(developer.book), lines: () => developer.lines, profile: { name: "botling" }, id: "DEV" }) as unknown as Bot;
    const lines: ChatRecord[] = [
      { id: "u1", role: "user", text: "Draw it", date: 0 },
      { id: "r1", role: "bot", text: "Here it is", date: 1, ...(engine ? { engine } : {}) },
    ];
    const flagged = { lines: () => lines, profile: { name: "eeg" }, appNotice: vi.fn() } as unknown as Bot;
    expect(watch.reportFeedback("wrong chart", "r1", flagged, null, [])).toBe(true);
    return developer.delivered;
  }

  it("the developer project has that head (claude beside a codex primary): claude gets the report", () => {
    expect(report(["codex", "claude"])).toEqual(["claude"]);
  });

  it("the developer project does not have it: its primary gets the report", () => {
    expect(report(["codex"])).toEqual(["codex"]);
  });

  it("a reply with no known engine, in a project created on codex whose main head is now claude: claude gets the report", () => {
    expect(report(["codex", "claude"], { main: "claude", engine: null })).toEqual(["claude"]);
  });
});

type Head = { engine: string; working: boolean; subagents: { running: unknown[] } };
const head = (engine: string): Head => ({ engine, working: false, subagents: { running: [] } });

/** `created`: the engine the bot was made with; `main`: the main head the user chose (by default the created one). */
function routines(heads: Head[], settings: Record<string, unknown> = {}, { created = "claude", main }: { created?: string; main?: string } = {}) {
  main ??= created;
  const folder = tempDir("route-head-routines");
  mkdirSync(join(folder, ".bot"), { recursive: true });
  const file = join(folder, ".bot", "routines.cron");
  writeFileSync(file, "# Routines\n");
  const saved: Record<string, unknown> = { ...settings };
  const delivered: string[] = [];
  const woken: string[] = [];
  const host = {
    readOnly: false, problem: null, shuttingDown: false, notice() {}, add() {},
    deliverTo(engine: string) { delivered.push(engine); return { id: "t", messageId: "m" }; },
    group: { prepareDelivery: (engine: string) => () => { woken.push(engine); } },
    waitingWorkers: () => [],
  } as unknown as RoutinesHost;
  const ctx = ctxWith({
    options: { emit() {}, ledger: { record() {}, forget() {} } }, engine: created, members: heads, id: "B", log() {},
    owner: ownerWith(heads.map((h) => h.engine), main),
    store: { loadSettings: () => saved, saveSetting(key: string, value: unknown) { saved[key] = value; } },
    profile: { folder, role: "manager" }, paths: { routines: ".bot/routines.cron" },
  });
  const book = new BotRoutines(host, ctx);
  book.setUpRoutines();
  return { book, delivered, woken, saved, file, add: (line: string) => appendFileSync(file, `${line}\n`) };
}
/** A run time kept in bot.json `routineRuns` two minutes before `t0`: the line is known, and due at the next minute. */
const ranBefore = (t0: number) => (t0 - Date.UTC(2001, 0, 1)) / 1000 - 120;

describe("C2: a routines.cron line wakes the head that wrote it; older lines wake the primary", () => {
  it("a line that appears while only the codex head works (its worker wrote it) wakes codex, and keeps doing so", () => {
    const claude = head("claude"), codex = head("codex");
    const r = routines([claude, codex]);
    codex.subagents.running = [{ id: "W1" }];
    const t0 = Date.now();
    r.add("* * * * * Check: look at the queue");
    r.book.checkRoutines(t0);
    expect(r.delivered).toEqual([]);
    codex.subagents.running = [];
    claude.working = true;
    r.book.checkRoutines(t0 + 61_000);
    expect(r.delivered).toEqual(["codex"]);
    expect(r.saved.routineEngines).toEqual({ [parseRoutine("* * * * * Check: look at the queue")!.id]: "codex" });
  });

  it("a script's @once line appended while codex's worker runs wakes codex", () => {
    const codex = head("codex");
    const r = routines([head("claude"), codex]);
    codex.subagents.running = [{ id: "W1" }];
    r.add("@once Alert: the run finished");
    r.book.checkRoutines(Date.now());
    expect(r.delivered).toEqual(["codex"]);
  });

  it("backward compatible: a line from before (no engine kept) wakes the primary even while codex works", () => {
    const line = "* * * * * Old: from before";
    const t0 = Date.now();
    const codex = head("codex");
    const r = routines([head("claude"), codex], { routineRuns: { [parseRoutine(line)!.id]: (t0 - Date.UTC(2001, 0, 1)) / 1000 - 120 } });
    r.add(line);
    codex.subagents.running = [{ id: "W1" }];
    r.book.checkRoutines(t0 + 61_000);
    expect(r.delivered).toEqual(["claude"]);
  });

  it("a kept head the chat no longer has, or two heads at work when the line appeared: the primary", () => {
    const line = "* * * * * Gone: its head was removed";
    const t0 = Date.now();
    const gone = routines([head("claude")], { routineRuns: { [parseRoutine(line)!.id]: (t0 - Date.UTC(2001, 0, 1)) / 1000 - 120 }, routineEngines: { [parseRoutine(line)!.id]: "codex" } });
    gone.add(line);
    gone.book.checkRoutines(t0 + 61_000);
    expect(gone.delivered).toEqual(["claude"]);

    const claude = head("claude"), codex = head("codex");
    const both = routines([claude, codex]);
    claude.working = true;
    codex.subagents.running = [{ id: "W1" }];
    both.add("* * * * * Both: who wrote it is unclear");
    both.book.checkRoutines(t0);
    both.book.checkRoutines(t0 + 61_000);
    expect(both.delivered).toEqual(["claude"]);
    expect(both.saved.routineEngines).toBeUndefined();
  });
});

describe("C2: the main head the user chose, and what bot.json keeps", () => {
  const id = (line: string) => parseRoutine(line)!.id;

  it("a bot created on codex whose main head is now claude: an ordinary routine wakes claude", () => {
    const line = "* * * * * Daily: summary";
    const t0 = Date.now();
    const r = routines([head("codex"), head("claude")], { routineRuns: { [id(line)]: ranBefore(t0) } }, { created: "codex", main: "claude" });
    appendFileSync(r.file, `${line}\n`);
    r.book.checkRoutines(t0 + 61_000);
    expect(r.delivered).toEqual(["claude"]);
  });

  it("a bot created on codex whose main head is now claude: a failing watch wakes claude", async () => {
    const line = "* * * * * Disk: !exit 3";
    const t0 = Date.now();
    const r = routines([head("codex"), head("claude")], { routineRuns: { [id(line)]: ranBefore(t0) } }, { created: "codex", main: "claude" });
    appendFileSync(r.file, `${line}\n`);
    r.book.checkRoutines(t0 + 61_000);
    await vi.waitFor(() => expect(r.woken).toEqual(["claude"]), { timeout: 10_000 });
  });

  it("two heads other than the main head at work when a line appears: nothing is kept, the main head wakes", () => {
    const codex = head("codex"), agy = head("agy");
    const r = routines([head("claude"), codex, agy]);
    codex.subagents.running = [{ id: "W1" }];
    agy.working = true;
    const t0 = Date.now();
    appendFileSync(r.file, "* * * * * Two: written while two heads worked\n");
    r.book.checkRoutines(t0);
    r.book.checkRoutines(t0 + 61_000);
    expect(r.saved.routineEngines).toBeUndefined();
    expect(r.delivered).toEqual(["claude"]);
  });

  it("the head kept in bot.json is read back when the bot starts again", () => {
    const line = "* * * * * Kept: written by codex's worker";
    const t0 = Date.now();
    const r = routines([head("claude"), head("codex")], { routineRuns: { [id(line)]: ranBefore(t0) }, routineEngines: { [id(line)]: "codex" } });
    appendFileSync(r.file, `${line}\n`);
    r.book.checkRoutines(t0 + 61_000);
    expect(r.delivered).toEqual(["codex"]);
  });

  it("a line taken out of routines.cron loses its kept head", () => {
    const line = "* * * * * Gone: removed by the user";
    const t0 = Date.now();
    const r = routines([head("claude"), head("codex")], { routineRuns: { [id(line)]: ranBefore(t0) }, routineEngines: { [id(line)]: "codex" } });
    r.book.checkRoutines(t0);
    expect(r.saved.routineEngines).toEqual({});
  });

  it("bot.json routineEngines: only engines are read back", () => {
    expect(fromRoutineEngines({ a: "codex", b: "gpt", c: 1, d: null, e: "claude", f: "agy" })).toEqual({ a: "codex", e: "claude", f: "agy" });
    expect(fromRoutineEngines(["codex"])).toEqual({});
    expect(fromRoutineEngines(null)).toEqual({});
  });
});

describe("C3: what the app says about a bot's @ goes to the head that wrote the @", () => {
  const MATH = "6AC64E3A-C7D7-4000-8000-0000000000D1";
  const FLUX = "6AC64E3A-C7D7-4000-8000-0000000000D2";
  const ASK = "@Math 請交勘誤稿，我再放進去。";

  function fixture() {
    const dir = tempDir("route-head-at");
    const folder = (name: string) => { const f = tempDir(`route-head-at-${name}`); mkdirSync(join(f, ".bot"), { recursive: true }); return f; };
    saveProjectRow(dir, { id: MATH, name: "Math", folder: folder("math"), avatar: "triangle" });
    saveProjectRow(dir, { id: FLUX, name: "flux-k8s", folder: folder("flux"), avatar: "cloud" });
    const core = new Core({ dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true,
      routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
    const sender = core.bots.get(FLUX)!, math = core.bots.get(MATH)!;
    const woken: { text: string; engine: string | null | undefined }[] = [];
    vi.spyOn(sender, "appNotice").mockImplementation(() => "n");
    vi.spyOn(sender, "appMessage").mockImplementation((text: string, engine?: string | null) => { woken.push({ text, engine }); return "m"; });
    vi.spyOn(math, "deliver").mockImplementation(async () => {});
    // The @ line in the sender's chat, written by its codex head.
    const line: ChatRecord = { id: "R1", role: "bot", text: ASK, date: 0, engine: "codex" };
    sender.add(line);
    return { core, conversations: core.conversations, sender, math, woken, line };
  }

  it("the callee's answer, then its worker's follow-up and a missed follow-up: each wakes codex", async () => {
    const h = fixture();
    try {
      h.conversations.receiveBotMention(h.line, h.sender);
      await vi.waitFor(() => expect(h.math.turn?.open).toBe(true));
      const turn = h.math.turn!;
      turn.reply.text = "勘誤稿在這裡。";
      h.math.finishTurn(turn, "done");
      await vi.waitFor(() => expect(h.woken).toHaveLength(1));
      const body = h.conversations.mentionLog.records[0]!.body;
      h.conversations.callInFollowUp(FLUX, h.math, body, { id: "N1", role: "bot", text: "排版也好了。", date: 1 });
      h.conversations.callInFollowUpMissed(FLUX, h.math, body, "it stopped");
      expect(h.woken.map((wake) => wake.engine)).toEqual(["codex", "codex", "codex"]);
    } finally { vi.restoreAllMocks(); await h.core.shutdown(); }
  });

  it("two @s to the same bot in other words, by codex then claude: a follow-up on the first goes to codex", async () => {
    const h = fixture();
    try {
      h.sender.add({ id: "R2", role: "bot", text: "@Math 另一件事", date: 1, engine: "claude" });
      const date = new Date().toISOString();
      h.conversations.mentionLog.add({ message: "R1", sender: FLUX, recipient: MATH, body: "請交勘誤稿", date });
      h.conversations.mentionLog.add({ message: "R2", sender: FLUX, recipient: MATH, body: "另一件事", date });
      h.conversations.callInFollowUp(FLUX, h.math, "請交勘誤稿", { id: "N1", role: "bot", text: "勘誤稿好了。", date: 2 });
      h.conversations.callInFollowUpMissed(FLUX, h.math, "另一件事", "it stopped");
      expect(h.woken.map((wake) => wake.engine)).toEqual(["codex", "claude"]);
    } finally { vi.restoreAllMocks(); await h.core.shutdown(); }
  });

  it("the same words @'d by codex, then (after a user line) by claude: news of the first @'s workers, coming late, goes to codex", async () => {
    const h = fixture();
    const started = (id: string) => h.math.onWorkerOutput({ kind: "subagentStarted", id, description: "errata", type: "claude-worker", prompt: "Errata.",
      background: true, execution: { run: 1, ownerSessionId: null, threadId: null, turnId: null } });
    const answer = async (text: string, origin?: string) => {
      await vi.waitFor(() => expect(h.math.turn?.open && (!origin || h.math.turn.origin === origin)).toBe(true));
      const turn = h.math.turn!;
      turn.reply.text = text;
      h.math.finishTurn(turn, "done");
    };
    const report = (id: string) => expect(botInternals(h.math).workerReport(`<app_task_result task_id="${id}" run="1">done</app_task_result>`, id, 1)).toBe(true);
    try {
      h.conversations.receiveBotMention(h.line, h.sender);
      await vi.waitFor(() => expect(h.math.turn?.callIn).toBe(FLUX));
      started("W1");
      started("W1b");
      await answer("開始做勘誤稿。");
      await vi.waitFor(() => expect(h.woken).toHaveLength(1));
      // codex's reply to that wake, with no @: the follow-up chain ends there.
      h.conversations.receiveBotMention({ id: "R1a", role: "bot", text: "好，等你。", date: 1, engine: "codex" }, h.sender);
      const later = toSwiftDate(Date.now() + 1000);
      h.sender.add({ id: "U1", role: "user", text: "再問一次", date: later });
      const again: ChatRecord = { id: "R2", role: "bot", text: ASK, date: later, engine: "claude" };
      h.sender.add(again);
      h.conversations.receiveBotMention(again, h.sender);
      await vi.waitFor(() => expect(h.math.turn?.callIn).toBe(FLUX));
      started("W2");
      await answer("再開一份。");
      await vi.waitFor(() => expect(h.woken).toHaveLength(2));
      report("W1");
      await answer("第一份勘誤稿好了。", "app");
      report("W1b");
      await answer("", "app"); // no words: codex is told its worker ended without an answer
      report("W2");
      await answer("第二份勘誤稿好了。", "app");
      expect(h.woken.map((wake) => wake.engine)).toEqual(["codex", "claude", "codex", "codex", "claude"]);
    } finally { vi.restoreAllMocks(); await h.core.shutdown(); }
  });

  it("a worker's route keeps the @ line it was started for, across a restart and an interrupted run", () => {
    let saved: unknown;
    const store = { load: () => saved, save: (work: Record<string, CallInWork>) => { saved = JSON.parse(JSON.stringify(work)); } };
    new CallInWorkBook(store).link("W1", FLUX, "請交勘誤稿", undefined, 1, "R1");
    const again = new CallInWorkBook(store);
    expect(again.relay("W1", "report", 1)?.mention).toBe("R1");
    again.continueInterrupted("W1", 1, 2);
    expect(new CallInWorkBook(store).relay("W1", "report", 2)?.mention).toBe("R1");
  });

  it("a callee that did not answer (busy): the notice wakes codex", async () => {
    const h = fixture();
    try {
      vi.spyOn(h.math, "groupTurn").mockResolvedValue({ kind: "busy" } as GuestAnswer);
      h.conversations.receiveBotMention(h.line, h.sender);
      await vi.waitFor(() => expect(h.woken).toHaveLength(1));
      expect(h.woken[0]!.engine).toBe("codex");
    } finally { vi.restoreAllMocks(); await h.core.shutdown(); }
  });
});

describe("C4: Maintainer's answer to a component ask goes to the head that asked", () => {
  function desk() {
    const root = tempDir("route-head-maintainer");
    const folder = join(root, "plugins", "ccb-components", "components");
    mkdirSync(join(folder, "todo"), { recursive: true });
    writeFileSync(join(folder, "todo", "template.html"), "<div>todo</div>");
    writeFileSync(join(folder, "todo", "about.md"), "A todo card.\n");
    const library = new ComponentLibrary(() => [folder]);
    let list: string[] = [];
    const woken: (string | null | undefined)[] = [];
    const bot = {
      id: "B1", profile: { name: "eeg" }, lastAsked: "Show my todos",
      get components() { return list; },
      get ownComponentNames() { return library.names.filter((name) => list.includes(name)); },
      setComponentList(names: string[]) { list = names; },
      appMessage(_text: string, engine?: string | null) { woken.push(engine); return "m"; },
      appNotice() { return "n"; },
    } as unknown as Bot;
    const maintainer = new MaintainerDesk({ root, maintainer: () => null, mainBot: () => null, bots: () => [bot], library, plugins: () => null, log: () => {} });
    return { maintainer, bot, woken };
  }

  it("a <component> in the claude head's reply that the library has: claude is woken to show it", async () => {
    const h = desk();
    expect(h.maintainer.handle(h.bot, [{ kind: "component", name: "todo", request: "a todo list" }], "claude")).toEqual([]);
    await vi.waitFor(() => expect(h.woken).toEqual(["claude"]));
  });

  it("a reply's <component> reaches Maintainer with the head that wrote it (decisions → the core's bot options → MaintainerDesk.handle)", async () => {
    const dir = tempDir("route-head-onrequests");
    const folder = tempDir("route-head-onrequests-eeg");
    mkdirSync(join(folder, ".bot"), { recursive: true });
    const EEG = "6AC64E3A-C7D7-4000-8000-0000000000D3";
    saveProjectRow(dir, { id: EEG, name: "eeg", folder, avatar: "cloud" });
    const core = new Core({ dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true,
      routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
    try {
      const bot = core.bots.get(EEG)!;
      const handle = vi.spyOn(core.maintainer, "handle").mockReturnValue([]);
      bot.decisions.handleRequests([{ kind: "component", name: "todo", request: "a todo list" }]);
      expect(handle).toHaveBeenCalledTimes(1);
      expect(handle.mock.calls[0]![2]).toBe(bot.engine);
      expect(bot.engine).toBeTruthy();
    } finally { vi.restoreAllMocks(); await core.shutdown(); }
  });

  it("Maintainer declines a new one the codex head asked for: codex hears it; an ask with no head named: the primary (undefined)", () => {
    const h = desk();
    const note = h.maintainer.askNote("weather", "the weather", false, h.bot, "codex");
    h.maintainer.decline(/id="([0-9a-f]{8})"/.exec(note)![1]!, "No data source.");
    const older = h.maintainer.askNote("clock", "a clock", false, h.bot);
    h.maintainer.decline(/id="([0-9a-f]{8})"/.exec(older)![1]!, "Not now.");
    expect(h.woken).toEqual(["codex", undefined]);
  });
});

describe("C5: a bot @'d into another chat answers on the main head the user chose", () => {
  type Status = Awaited<Turn["done"]>;
  /** A head (`engine`) whose turns answer `reply` from that head when they begin; `busy`: it has a turn under way. */
  function headOf(engine: string, { busy = false } = {}) {
    const began: Turn[] = [];
    const head: GuestHead & { engine: string; session: { sessionId: string } } = {
      engine, session: { sessionId: `session-${engine}` },
      turn: busy ? fake<Turn>({ id: "own" }) : null, queue: [], tidying: false, deferred: null, claimHold: null, problem: null,
      turns: { close() {}, ignoreNext() {} },
      newTurn() {
        let resolve!: (status: Status) => void;
        const done = new Promise<Status>((r) => { resolve = r; });
        return fake<Turn>({ id: `${engine}-turn`, messageId: "m", open: true, sent: false, steps: [], reply: new ReplyText(), done, resolve });
      },
      begin(turn) { began.push(turn); turn.onReply?.(`from ${engine}`); },
      next() {}, updated() {},
    };
    return { head, began };
  }

  /** A bot created on `created` whose heads are codex and claude and whose main head the user chose is `main`. */
  function bot(created: string, main: string | null, { busy = [] as string[], partnerMade = true } = {}) {
    const heads = Object.fromEntries(["codex", "claude"].map((engine) => [engine, headOf(engine, { busy: busy.includes(engine) })]));
    const own = heads[created]!;
    const host = fake<GuestsHost>({ ...own.head, records: [], shuttingDown: false, session: own.head.session, denialAsks: new Map(), approvals: new Map(), add() {} });
    const made: string[] = [];
    const owner = {
      headsSettings: { engines: [created, ...["codex", "claude"].filter((engine) => engine !== created)], answerWith: main }, group: { appPrimary: () => null },
      makePartner(engine: string) { made.push(engine); return heads[engine]!.head; },
    };
    const book = new BotGuests(host, ctxWith({
      options: {}, engine: created, id: "math", profile: { name: "Math" }, owner, members: [host, ...Object.values(heads).filter((h) => h !== own).map((h) => h.head)],
      botFor: (engine: string) => (engine === created ? host : partnerMade ? heads[engine]!.head : null),
    }));
    return { book, heads, made };
  }

  it("created on codex, main head claude: the guest turn runs on claude, carries the @ for its workers' news, and the answer is claude's", async () => {
    const { book, heads } = bot("codex", "claude");
    const answer = await book.groupTurn("@Math hi", 0, 1000, { callIn: "FLUX", asked: "hi", mention: "R1" });
    expect(answer).toMatchObject({ kind: "reply", text: "from claude", engine: "claude" });
    expect(heads.codex!.began).toEqual([]);
    // What a worker started in this turn reads (`linkCallInWork`: the claude head's own turn), so its news goes back via claude.
    expect(heads.claude!.began).toMatchObject([{ guest: true, callIn: "FLUX", callInAsked: "hi", callInMention: "R1" }]);
  });

  it("the claude head not made yet: it is made for the guest turn", async () => {
    const { book, heads, made } = bot("codex", "claude", { partnerMade: false });
    expect(await book.groupTurn("@Math hi", 0, 1000)).toMatchObject({ kind: "reply", engine: "claude" });
    expect(made).toEqual(["claude"]);
    expect(heads.claude!.began).toHaveLength(1);
  });

  it("the main head the user chose is the created one (codex), or none was chosen: codex answers, as before", async () => {
    for (const main of ["codex", null]) {
      const { book, heads } = bot("codex", main);
      expect(await book.groupTurn("@Math hi", 0, 1000)).toMatchObject({ kind: "reply", engine: "codex" });
      expect(heads.claude!.began).toEqual([]);
    }
  });

  it("whether it takes a guest now, or must wait, is the main head's state, not the created head's", async () => {
    expect(bot("codex", "claude", { busy: ["codex"] }).book.takesGuest).toBe(true);
    expect(bot("codex", "claude", { busy: ["claude"] }).book.takesGuest).toBe(false);
    expect(await bot("codex", "claude", { busy: ["claude"] }).book.groupTurn("@Math hi", 0, 1000)).toEqual({ kind: "busy" });
  });

  it("its own chat's copy of the call-in keeps the session of the head that answered", () => {
    const { book } = bot("codex", "claude");
    const kept: ChatRecord[] = [];
    (book as unknown as { host: { add(record: ChatRecord): void } }).host.add = (record) => { kept.push(record); };
    book.keepCallIn("Called into flux's chat with @: hi", 0, { id: "x", role: "bot", text: "from claude", date: 1, engine: "claude" });
    expect(kept[1]).toMatchObject({ engine: "claude", session: "session-claude" });
  });
});
