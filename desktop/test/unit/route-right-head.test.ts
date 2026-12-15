// What the app tells a chat about one head's line goes to that head, not always the primary (the user, 2026-12-15:
// 「主要的回復明明就是 claude 為什麼我回報問題的時後是 codex ??」; audit .bot/artifacts/prompt-conflicts/report.md §C):
// C1 a "not right" report goes to the head that wrote the flagged reply; C2 a routines.cron line wakes the head that wrote
// it (old lines: the primary); C3 the answer, no answer and follow-ups of a bot's @ go to the head that wrote the @;
// C4 Maintainer's answer to a component ask goes to the head that asked. Each falls back to the primary when the chat
// does not have that head (`BotRecords.headOr`, as `server/bad-chart.ts` picks the head that drew a chart).
import { describe, expect, it, vi } from "vitest";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BotContext } from "../../src/core/bot/context";
import { BotRecords, type RecordsHost } from "../../src/core/bot/records";
import { BotRoutines, type RoutinesHost } from "../../src/core/bot/bot-routines";
import { CoreWatch, type WatchHost } from "../../src/core/server/watch";
import { Core } from "../../src/core/server";
import type { Bot, GuestAnswer } from "../../src/core/bot";
import { MaintainerDesk } from "../../src/core/maintainer";
import { ComponentLibrary } from "../../src/core/components/library";
import { parseRoutine } from "../../src/core/routines";
import { saveProjectRow } from "../../src/core/projects";
import type { ChatRecord } from "../../src/core/store/records";
import { tempDir } from "../helpers";

/** A BotContext with only the given members (own properties shadow the real getters, which would reach a `Bot`). */
function ctxWith(parts: Record<string, unknown>): BotContext {
  return Object.create(BotContext.prototype, Object.fromEntries(Object.entries(parts).map(([key, value]) => [key, { value }])));
}

/** A chat whose primary head is `primary` and whose heads are `heads`: its records book and the heads its turns went to. */
function chat(primary: string, heads: string[]) {
  const delivered: string[] = [];
  const lines: ChatRecord[] = [];
  const host: RecordsHost = {
    shuttingDown: false, questions: { refuseIfClosed() {} }, emit() {}, updated() {},
    deliverTo(head) { delivered.push(head); return { id: `turn-${delivered.length}`, messageId: "reply" }; },
  };
  const book = new BotRecords(host, ctxWith({ options: {}, engine: primary, profile: { name: "botling" }, members: heads.map((engine) => ({ engine })) }));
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
});

describe("C1: a flagged reply's report goes to the head that wrote it", () => {
  function report(developerHeads: string[]) {
    const dataDir = tempDir("route-head-feedback");
    const developer = chat("codex", developerHeads);
    const watch = new CoreWatch({ options: { dataDir }, bot: () => null } as unknown as WatchHost);
    watch.developerProject = () => ({ relay: developer.book.relay.bind(developer.book), lines: () => developer.lines, profile: { name: "botling" }, id: "DEV" }) as unknown as Bot;
    const lines: ChatRecord[] = [
      { id: "u1", role: "user", text: "Draw it", date: 0 },
      { id: "r1", role: "bot", text: "Here it is", date: 1, engine: "claude" },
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
});

describe("C2: a routines.cron line wakes the head that wrote it; older lines wake the primary", () => {
  type Head = { engine: string; working: boolean; subagents: { running: unknown[] } };
  const head = (engine: string): Head => ({ engine, working: false, subagents: { running: [] } });

  function routines(heads: Head[], settings: Record<string, unknown> = {}) {
    const folder = tempDir("route-head-routines");
    mkdirSync(join(folder, ".bot"), { recursive: true });
    const file = join(folder, ".bot", "routines.cron");
    writeFileSync(file, "# Routines\n");
    const saved: Record<string, unknown> = { ...settings };
    const delivered: string[] = [];
    const host = {
      readOnly: false, problem: null, shuttingDown: false, notice() {}, add() {},
      deliverTo(engine: string) { delivered.push(engine); return { id: "t", messageId: "m" }; },
      group: { prepareDelivery: () => () => undefined },
    } as unknown as RoutinesHost;
    const ctx = ctxWith({
      options: { emit() {}, ledger: { record() {}, forget() {} } }, engine: "claude", members: heads, id: "B", log() {},
      store: { loadSettings: () => saved, saveSetting(key: string, value: unknown) { saved[key] = value; } },
      profile: { folder, role: "manager" }, paths: { routines: ".bot/routines.cron" },
    });
    const book = new BotRoutines(host, ctx);
    book.setUpRoutines();
    return { book, delivered, saved, add: (line: string) => appendFileSync(file, `${line}\n`) };
  }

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

  it("Maintainer declines a new one the codex head asked for: codex hears it; an ask with no head named: the primary (undefined)", () => {
    const h = desk();
    const note = h.maintainer.askNote("weather", "the weather", false, h.bot, "codex");
    h.maintainer.decline(/id="([0-9a-f]{8})"/.exec(note)![1]!, "No data source.");
    const older = h.maintainer.askNote("clock", "a clock", false, h.bot);
    h.maintainer.decline(/id="([0-9a-f]{8})"/.exec(older)![1]!, "Not now.");
    expect(h.woken).toEqual(["codex", undefined]);
  });
});
