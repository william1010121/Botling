// The user's "Always allow" list: seen and taken back one entry at a time (`bot.alwaysAllowed`, `….remove`).
// A removed entry must really end: after a restart, on every head, and in a claude already running. So the app's
// rules reach claude by `apply_flag_settings` only (rules given in `--settings` last as long as the process).
import { EventEmitter } from "node:events";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { PassThrough } from "node:stream";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Bot } from "../../src/core/bot";
import { ClaudeHead, type HeadConfig } from "../../src/core/agent/head";
import { parseLine } from "../../src/core/agent/stream";
import { ClaudeWorkerAdapter } from "../../src/core/agent/claude-workers";
import type { ProcessTreeAdapter } from "../../src/core/process/tree";
import { ProcessLedger } from "../../src/core/process/ledger";
import { mainProfile } from "../../src/core/store/workspace";
import { botPrompts } from "../../src/core/prompts";
import { CommandTypeEnum, PROTOCOL_VERSION, RENDERER_COMMANDS, USER_ONLY_COMMAND_TYPES, parseInbound } from "../../src/contract";
import { COMMAND_SCOPES } from "../../src/protocol/scopes";
import { COMMAND_ROUTES } from "../../src/server/intents/commands";
import { READ_COMMANDS } from "../../src/main-v3/adapter-types";
import { grantAllows } from "../../src/server/slots/grant-check";
import { fakeCommand, foreign } from "../helpers/typed-fakes";
import { tempDir } from "../helpers";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); vi.restoreAllMocks(); });

/** A Bot on `dir` (made again on the same folder: the app restarted). `heads`: two or more give it partner heads. */
function open(dir: string, saved?: Record<string, unknown>) {
  const profile = mainProfile(dir);
  mkdirSync(profile.storeDir, { recursive: true });
  const file = join(profile.storeDir, "bot.json");
  if (saved) writeFileSync(file, JSON.stringify(saved));
  const bot = new Bot({ profile, deferStartup: true,
    ledger: new ProcessLedger(join(dir, "ledger.json")),
    headConfig() { throw new Error("No CLI needed"); },
    prompts: () => botPrompts({ profile, engine: "claude" }),
    emit() {}, log() {},
    approvalTimeoutMs: 60_000, idleMs: 60_000, interruptGraceMs: 10,
  });
  cleanups.push(async () => { bot.head = null; await bot.shutdown({ tidy: false }); });
  const stored = () => (JSON.parse(readFileSync(file, "utf8")) as { alwaysAllowed?: string[] }).alwaysAllowed;
  return { bot, stored };
}

/** A running claude head whose `allow` and `answer` are only recorded. */
function running(bot: Bot, dir: string) {
  const head = new ClaudeHead({ command: process.execPath, cwd: dir, sessionId: "s", resume: false, allowedTools: [] }, { onItem() {}, onExit() {} });
  head.running = true;
  bot.head = head;
  cleanups.unshift(async () => { head.running = false; });
  return { head, allow: vi.spyOn(head, "allow").mockImplementation(() => {}), answer: vi.spyOn(head, "answer").mockImplementation(() => {}) };
}

const ENTRIES = ["Edit", "Bash(npm test)", "WebFetch(domain:example.com)"];

describe("taking an entry back", () => {
  it("is gone from the list, from bot.json and after a restart; the other entries stay", () => {
    const dir = tempDir("always-remove");
    const first = open(dir, { engine: "claude", alwaysAllowed: ENTRIES });
    expect(first.bot.alwaysAllowedEntries).toEqual(ENTRIES);
    expect(first.bot.removeAlwaysAllowed("Bash(npm test)")).toEqual(["Edit", "WebFetch(domain:example.com)"]);
    expect(first.stored()).toEqual(["Edit", "WebFetch(domain:example.com)"]);
    expect(first.bot.allowRules).toEqual(["WebFetch(domain:example.com)"]);
    const again = open(dir);
    expect(again.bot.alwaysAllowedEntries).toEqual(["Edit", "WebFetch(domain:example.com)"]);
    expect(again.bot.allowRules).toEqual(["WebFetch(domain:example.com)"]);
  });

  it("another bot keeps the same entry", () => {
    const one = open(tempDir("always-one"), { engine: "claude", alwaysAllowed: ["Bash(npm test)"] });
    const other = open(tempDir("always-other"), { engine: "claude", alwaysAllowed: ["Bash(npm test)"] });
    one.bot.removeAlwaysAllowed("Bash(npm test)");
    expect(other.bot.alwaysAllowedEntries).toEqual(["Bash(npm test)"]);
    expect(other.stored()).toEqual(["Bash(npm test)"]);
  });

  it("an unknown or already removed entry changes nothing and reaches no process", () => {
    const dir = tempDir("always-unknown");
    const { bot, stored } = open(dir, { engine: "claude", alwaysAllowed: ["Bash(npm test)"] });
    const { allow } = running(bot, dir);
    expect(bot.removeAlwaysAllowed("Bash(npm run other)")).toEqual(["Bash(npm test)"]);
    expect(allow).not.toHaveBeenCalled();
    expect(bot.removeAlwaysAllowed("Bash(npm test)")).toEqual([]);
    expect(bot.removeAlwaysAllowed("Bash(npm test)")).toEqual([]);
    expect(allow).toHaveBeenCalledTimes(1);
    expect(stored()).toEqual([]);
  });

  it("a save that fails leaves the entry listed and in effect", () => {
    const dir = tempDir("always-unsaved");
    const { bot } = open(dir, { engine: "claude", alwaysAllowed: ["Bash(npm test)"] });
    const { allow } = running(bot, dir);
    vi.spyOn(bot.store, "saveSetting").mockImplementation(() => { throw new Error("disk full"); });
    expect(() => bot.removeAlwaysAllowed("Bash(npm test)")).toThrow("disk full");
    expect(bot.alwaysAllowedEntries).toEqual(["Bash(npm test)"]);
    expect(allow).not.toHaveBeenCalled();
  });

  it("a removed tool asks again, and one that stays does not", () => {
    const dir = tempDir("always-ask");
    const { bot } = open(dir, { engine: "claude", alwaysAllowed: ["Edit", "Write"] });
    const { head, answer } = running(bot, dir);
    bot.removeAlwaysAllowed("Edit");
    bot.ask(head, { kind: "permission", requestId: "r1", tool: "Write", summary: "a.txt", input: { file_path: "/x/a.txt" } }, null);
    expect(answer).toHaveBeenCalledWith("r1", true, { file_path: "/x/a.txt" });
    answer.mockClear();
    bot.ask(head, { kind: "permission", requestId: "r2", tool: "Edit", summary: "a.txt", input: { file_path: "/x/a.txt" } }, null);
    expect(answer).not.toHaveBeenCalled();
    expect(bot.records.filter((record) => record.permissionTool).map((record) => record.permissionTool)).toEqual(["Edit"]);
  });

  it("a command allowed always, removed, then blocked again offers Allow again", () => {
    const dir = tempDir("always-block");
    const { bot } = open(dir, { engine: "claude" });
    const { head, allow } = running(bot, dir);
    vi.spyOn(head, "send").mockImplementation(() => {});
    const block = (id: string) => {
      bot.onItem(head, { kind: "toolUse", id, tool: "Bash", title: "Run rm -rf build", detail: "rm -rf build", parent: null, input: { command: "rm -rf build" } });
      bot.onItem(head, { kind: "permissionDenied", toolUseId: id, tool: "Bash", reason: "deletes it", confirmed: true });
    };
    const cards = () => bot.records.filter((record) => record.permissionTool);
    block("t1");
    bot.choose(cards()[0]!.id, 1);
    expect(bot.alwaysAllowedEntries).toEqual(["Bash(rm -rf build)"]);
    bot.removeAlwaysAllowed("Bash(rm -rf build)");
    expect(allow.mock.calls.at(-1)).toEqual([[]]);
    block("t2");
    expect(cards().at(-1)!.choices!.map((choice) => choice.action)).toEqual(["allowOnce", "alwaysAllow", "deny"]);
  });

  it("a rule of the same text allowed once in this run goes too", () => {
    const dir = tempDir("always-once-too");
    const { bot } = open(dir, { engine: "claude" });
    const { head, allow } = running(bot, dir);
    vi.spyOn(head, "send").mockImplementation(() => {});
    // The same command blocked twice before either card was answered: one "once", one "always".
    for (const id of ["t1", "t2"]) {
      bot.onItem(head, { kind: "toolUse", id, tool: "Bash", title: "Run make", detail: "make", parent: null, input: { command: "make" } });
      bot.onItem(head, { kind: "permissionDenied", toolUseId: id, tool: "Bash", reason: "runs things", confirmed: true });
    }
    const [once, always] = bot.records.filter((record) => record.permissionTool);
    bot.choose(once!.id, 0);
    bot.choose(always!.id, 1);
    bot.removeAlwaysAllowed("Bash(make)");
    expect(bot.allowRules).toEqual([]);
    expect(allow.mock.calls.at(-1)).toEqual([[]]);
  });

  it("reaches a running head and the running workers with what is left", () => {
    const dir = tempDir("always-running");
    const { bot } = open(dir, { engine: "claude", alwaysAllowed: ["Bash(npm test)", "Bash(make)"] });
    const { allow } = running(bot, dir);
    const workers = vi.fn();
    bot.claudeWorkerHost = foreign({ allow: workers, shutdown: async () => {}, running: [], slotsChanged() {} });
    bot.removeAlwaysAllowed("Bash(npm test)");
    expect(allow.mock.calls).toEqual([[["Bash(make)"]]]);
    expect(workers.mock.calls).toEqual([[["Bash(make)"]]]);
    bot.claudeWorkerHost = null;
  });

  it("several heads: the list is the union, and the entry leaves every head", () => {
    const dir = tempDir("always-heads");
    const { bot, stored } = open(dir, { engine: "claude", heads: { engines: ["claude", "codex"], answerWith: "claude", codexModel: "m" }, alwaysAllowed: ["Edit", "Bash(npm test)"] });
    expect(bot.members.length).toBe(2);
    const partner = bot.members.find((member) => member !== bot)!;
    partner.questions.alwaysAllowed = [...partner.questions.alwaysAllowed, "Write"];
    expect(bot.alwaysAllowedEntries).toEqual(["Edit", "Bash(npm test)", "Write"]);
    expect(bot.removeAlwaysAllowed("Edit")).toEqual(["Bash(npm test)", "Write"]);
    for (const member of bot.members) expect(member.questions.alwaysAllowed).not.toContain("Edit");
    expect(stored()).toEqual(["Bash(npm test)"]);
    // Only a partner has it: it goes too.
    expect(bot.removeAlwaysAllowed("Write")).toEqual(["Bash(npm test)"]);
  });
});

/** A bot on claude that raises claude's own permission frames; `added` is what only the app puts on one. */
function asking(saved: Record<string, unknown> = {}) {
  const dir = tempDir("always-others");
  const { bot } = open(dir, { engine: "claude", ...saved });
  const { head, answer } = running(bot, dir);
  const cards = () => bot.records.filter((record) => record.permissionTool);
  const ask = (id: string, tool: string, input: Record<string, unknown>, request: Record<string, unknown> = {}, added: { workerId?: string; noAlways?: boolean } = {}) => {
    const line = JSON.stringify({ type: "control_request", request_id: id, request: { subtype: "can_use_tool", tool_name: tool, input, ...request } });
    for (const item of parseLine(line)) if (item.kind === "permission") bot.ask(head, { ...item, ...added }, null);
  };
  const fetch = (id: string, request: Record<string, unknown> = {}, added: { workerId?: string } = {}) => {
    ask(id, "WebFetch", { url: `https://${id}.example` }, request, added);
    return cards().at(-1)!;
  };
  const sent = (id: string) => answer.mock.calls.filter(([request]) => request === id).map(([, allow]) => allow);
  return { bot, head, ask, fetch, cards, sent };
}
const NO_ALWAYS = { suppress_always_allow_rule: true };
const at = (card: Bot["records"][number], action: string) => card.choices!.findIndex((choice) => choice.action === action);

describe("Always allow and the tool's other open cards", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("a card that offers no Always keeps waiting: nothing is sent for it and it shows no pick", () => {
    vi.useFakeTimers();
    const { bot, fetch, sent } = asking();
    const one = fetch("one"), two = fetch("two", NO_ALWAYS);
    expect(two.choices!.map((choice) => choice.action)).toEqual(["allowOnce", "deny"]);
    bot.choose(one.id, at(one, "alwaysAllow"));
    expect(sent("two")).toEqual([]);
    expect(two.chosen).toBeUndefined();
    // Still an open card: its time runs out as before.
    vi.advanceTimersByTime(60_000);
    expect(sent("two")).toEqual([false]);
  });

  it("the card left waiting still takes either pick", () => {
    for (const [action, allow] of [["allowOnce", true], ["deny", false]] as const) {
      const { bot, fetch, sent } = asking();
      const one = fetch("one"), two = fetch("two", NO_ALWAYS);
      bot.choose(one.id, at(one, "alwaysAllow"));
      expect(bot.choose(two.id, at(two, action))).toEqual({ accepted: true });
      expect(sent("two")).toEqual([allow]);
    }
  });

  it("the turn's end closes the card left waiting with one no; a worker's outlives the turn", () => {
    const { bot, fetch, sent } = asking();
    const one = fetch("one");
    fetch("two", NO_ALWAYS);
    fetch("three", NO_ALWAYS, { workerId: "w" });
    bot.choose(one.id, at(one, "alwaysAllow"));
    bot.settleTurnApprovals();
    expect(sent("two")).toEqual([false]);
    expect(sent("three")).toEqual([]);
  });

  it("a card that offers it in another place is answered with its own button", () => {
    const { bot, fetch, sent } = asking();
    const one = fetch("one"), two = fetch("two");
    // Its Always moved to the end: the first card's index is its "Don't allow".
    two.choices!.push(...two.choices!.splice(at(two, "alwaysAllow"), 1));
    const changed = vi.spyOn(bot, "changed");
    bot.choose(one.id, at(one, "alwaysAllow"));
    expect(sent("two")).toEqual([true]);
    expect(changed).toHaveBeenCalledWith(two);
    expect(two.choices![two.chosen!]!.action).toBe("alwaysAllow");
  });

  it("a waiting card whose line is gone is sent nothing", () => {
    const { bot, fetch, sent } = asking();
    const one = fetch("one"), two = fetch("two");
    bot.records = bot.records.filter((record) => record.id !== two.id);
    bot.choose(one.id, at(one, "alwaysAllow"));
    expect(sent("two")).toEqual([]);
  });

  it("a Codex reviewer's refusal of the same tool is not answered", () => {
    const { bot, head, fetch, cards, sent } = asking();
    const one = fetch("one");
    bot.questions.showReviewRefusal(head, { kind: "permission", requestId: "review:x", tool: "WebFetch", summary: "x", input: {} });
    const refusal = cards().at(-1)!;
    bot.choose(one.id, at(one, "alwaysAllow"));
    expect(refusal.chosen).toBeUndefined();
    expect(sent("review:x")).toEqual([]);
  });
});

describe("a request no always rule may cover, after the tool was allowed always", () => {
  it("WebFetch: a card is shown", () => {
    const { bot, fetch, cards, sent } = asking();
    const one = fetch("one");
    bot.choose(one.id, at(one, "alwaysAllow"));
    fetch("two", NO_ALWAYS);
    expect(sent("two")).toEqual([]);
    expect(cards()).toHaveLength(2);
  });

  it("a command allowed always, then claude's own safety check on it: a card is shown", () => {
    const command = "rm -rf $D/build";
    const { ask, cards, sent } = asking({ alwaysAllowed: [`Bash(${command})`] });
    ask("two", "Bash", { command }, { ...NO_ALWAYS, decision_reason_type: "safetyCheck", decision_reason: "Dangerous rm operation on possibly-empty variable path" });
    expect(sent("two")).toEqual([]);
    expect(cards()).toHaveLength(1);
  });

  it("the head's app_wait allowed always, then a worker's: a card is shown", () => {
    const { bot, ask, cards, sent } = asking();
    ask("one", "mcp__botling__app_wait", { command: "true" });
    const one = cards()[0]!;
    bot.choose(one.id, at(one, "alwaysAllow"));
    ask("two", "mcp__botling__app_wait", { command: "false" }, {}, { workerId: "w", noAlways: true });
    expect(sent("two")).toEqual([]);
    expect(cards()).toHaveLength(2);
  });

  it("a moved worker's request goes to its owner, not to this head's rule", () => {
    const { bot } = open(tempDir("always-moved-no-rule"), { engine: "claude", headAlwaysAllowed: { claude: ["WebSearch"] } });
    const approval = vi.fn(() => true);
    bot.options.agents = foreign<NonNullable<Bot["options"]["agents"]>>({ movedOut: () => new Set(["w1"]), approval, retained: () => [] });
    const answer = vi.fn();
    const item = { kind: "permission" as const, requestId: "r1", tool: "WebSearch", summary: "x", input: {}, workerId: "w1", noAlways: true };
    expect(bot.questions.routeWorkerApproval(foreign<Parameters<Bot["questions"]["routeWorkerApproval"]>[0]>({ answer }), item)).toBe(true);
    expect(answer).not.toHaveBeenCalled();
    expect(approval).toHaveBeenCalledOnce();
    bot.options.agents = undefined;
  });
});

describe("a rule allowed on a head that is not the primary", () => {
  const codexSecond = { engine: "claude", heads: { engines: ["claude", "codex"], answerWith: "claude", codexModel: "m" } };
  const claudeSecond = { engine: "codex", heads: { engines: ["claude", "codex"], answerWith: "codex", codexModel: "m" } };
  const partnerOf = (bot: Bot) => bot.members.find((member) => member !== bot)!;
  const write = (requestId: string) => ({ kind: "permission" as const, requestId, tool: "WebSearch", summary: "a.txt", input: { file_path: "/x/a.txt" } });
  const asks = (bot: Bot, dir: string, requestId: string) => {
    const { head, answer } = running(bot, dir);
    bot.ask(head, write(requestId), null);
    return answer.mock.calls.length === 0;
  };
  /** "Always allow WebSearch" pressed on the codex partner's own card. */
  function allowedOnCodex(dir: string) {
    const first = open(dir, codexSecond);
    const partner = partnerOf(first.bot);
    expect(asks(partner, dir, "r1")).toBe(true);
    const card = partner.records.find((record) => record.permissionTool)!;
    expect(card.choices![1]!.action).toBe("alwaysAllow");
    first.bot.choose(card.id, 1);
    return first;
  }

  it("a tool: still allowed after a restart, on that engine only, and listed", () => {
    const dir = tempDir("always-partner");
    const first = allowedOnCodex(dir);
    expect(first.bot.alwaysAllowedEntries).toEqual(["WebSearch"]);
    const again = open(dir);
    expect(again.bot.alwaysAllowedEntries).toEqual(["WebSearch"]);
    expect(asks(partnerOf(again.bot), dir, "r2")).toBe(false);
    expect(asks(again.bot, dir, "r3")).toBe(true);
  });

  it("goes with its engine when that one leads", () => {
    const dir = tempDir("always-partner-leads");
    allowedOnCodex(dir);
    const again = open(dir, { ...claudeSecond, headAlwaysAllowed: open(dir).bot.store.loadSettings().headAlwaysAllowed });
    expect(asks(again.bot, dir, "r2")).toBe(false);
    expect(asks(partnerOf(again.bot), dir, "r3")).toBe(true);
  });

  it("removed: gone from the list and asked again after a restart", () => {
    const dir = tempDir("always-partner-removed");
    allowedOnCodex(dir);
    const again = open(dir);
    expect(again.bot.removeAlwaysAllowed("WebSearch")).toEqual([]);
    expect(asks(partnerOf(again.bot), dir, "r2")).toBe(true);
    const third = open(dir);
    expect(third.bot.alwaysAllowedEntries).toEqual([]);
    expect(asks(partnerOf(third.bot), dir, "r3")).toBe(true);
  });

  it("a head the bot no longer has: its rule is still listed, and can be removed", () => {
    const dir = tempDir("always-partner-gone");
    allowedOnCodex(dir);
    const { headAlwaysAllowed } = open(dir).bot.store.loadSettings();
    const alone = open(dir, { engine: "claude", headAlwaysAllowed });
    expect(alone.bot.members.length).toBe(1);
    expect(alone.bot.alwaysAllowedEntries).toEqual(["WebSearch"]);
    expect(asks(alone.bot, dir, "r2")).toBe(true);
    expect(alone.bot.removeAlwaysAllowed("WebSearch")).toEqual([]);
    expect(partnerOf(open(dir, { ...codexSecond, headAlwaysAllowed: alone.bot.store.loadSettings().headAlwaysAllowed }).bot).alwaysAllowedEntries).toEqual([]);
  });

  it("a blocked command (auto mode): the partner's claude gets the rule again after a restart, the primary does not", () => {
    const dir = tempDir("always-partner-blocked");
    const first = open(dir, claudeSecond);
    const partner = partnerOf(first.bot);
    const { head } = running(partner, dir);
    vi.spyOn(head, "send").mockImplementation(() => {});
    partner.onItem(head, { kind: "toolUse", id: "t1", tool: "Bash", title: "Run make", detail: "make", parent: null, input: { command: "make" } });
    partner.onItem(head, { kind: "permissionDenied", toolUseId: "t1", tool: "Bash", reason: "runs things", confirmed: true });
    first.bot.choose(partner.records.find((record) => record.permissionTool)!.id, 1);
    expect(partner.allowRules).toEqual(["Bash(make)"]);
    const again = open(dir);
    expect(partnerOf(again.bot).allowRules).toEqual(["Bash(make)"]);
    expect(again.bot.allowRules).toEqual([]);
  });

  it("a moved worker is answered by a rule of this head's engine", () => {
    const { bot } = open(tempDir("always-partner-moved"), { engine: "claude", headAlwaysAllowed: { claude: ["WebSearch"] } });
    const approval = vi.fn(() => true);
    bot.options.agents = foreign<NonNullable<Bot["options"]["agents"]>>({ movedOut: () => new Set(["w1"]), approval, retained: () => [] });
    const answer = vi.fn();
    const item = { ...write("r1"), workerId: "w1" };
    expect(bot.questions.routeWorkerApproval(foreign<Parameters<Bot["questions"]["routeWorkerApproval"]>[0]>({ answer }), item)).toBe(true);
    expect(answer).toHaveBeenCalledWith("r1", true, item.input);
    expect(approval).not.toHaveBeenCalled();
    bot.options.agents = undefined;
  });

  it("what an older build left in the partner's own bot.json is not picked up: it may hold rules since removed", () => {
    const dir = tempDir("always-partner-old");
    const partnerDir = join(mainProfile(dir).storeDir, "partner-codex");
    mkdirSync(partnerDir, { recursive: true });
    writeFileSync(join(partnerDir, "bot.json"), JSON.stringify({ alwaysAllowed: ["WebSearch"] }));
    const { bot } = open(dir, codexSecond);
    expect(bot.alwaysAllowedEntries).toEqual([]);
    expect(asks(partnerOf(bot), dir, "r1")).toBe(true);
  });
});

/** A claude process that records what is written to it and answers `initialize`. */
function transport(config: Partial<HeadConfig> = {}) {
  const writes: any[] = [];
  let args: string[] = [];
  const adapter: ProcessTreeAdapter = { platform: "test", verified: true, spawn(_command, given) {
    args = [...given];
    const child = foreign<ChildProcessWithoutNullStreams>(Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() }));
    child.stdin.on("data", (chunk) => { for (const line of String(chunk).trim().split("\n")) writes.push(JSON.parse(line)); });
    return { pid: 1, child, terminate: async () => ({ killed: [], forced: false }) };
  } };
  const head = new ClaudeHead({ command: "/test/claude", cwd: "/", sessionId: "s", resume: false, allowedTools: [], ...config }, { onItem() {}, onExit() {} }, adapter);
  head.start();
  const settings = () => (args.includes("--settings") ? JSON.parse(args[args.indexOf("--settings") + 1]!) : {}) as { permissions?: unknown };
  const applied = () => writes.filter((w) => w.request?.subtype === "apply_flag_settings").map((w) => w.request.settings.permissions);
  return { head, writes, settings, applied };
}

describe("a claude's rules at launch", () => {
  it("come by apply_flag_settings, never in --settings, so a shorter list replaces them", () => {
    const t = transport({ allowRules: ["Bash(npm test)"] });
    expect(t.settings().permissions).toBeUndefined();
    expect(t.applied()).toEqual([{ allow: ["Bash(npm test)"] }]);
    expect(t.writes.map((w) => w.request?.subtype)).toEqual(["initialize", "apply_flag_settings"]);
    t.head.allow([]);
    expect(t.applied().at(-1)).toEqual({ allow: [] });
  });

  it("with the engine layer, the user's own rules stay in --settings and in what replaces the list", () => {
    const own = { permissions: { allow: ["Bash(ls)"], deny: ["Bash(curl:*)"] } };
    const t = transport({ allowRules: ["Bash(npm test)"], engineLayer: true, userSettings: own });
    expect(t.settings().permissions).toEqual(own.permissions);
    expect(t.applied()).toEqual([{ allow: ["Bash(ls)", "Bash(npm test)"], deny: ["Bash(curl:*)"] }]);
    t.head.allow([]);
    expect(t.applied().at(-1)).toEqual({ allow: ["Bash(ls)"], deny: ["Bash(curl:*)"] });
  });

  it("no rules, or a harmless process: nothing is applied", () => {
    expect(transport().applied()).toEqual([]);
    expect(transport({ allowRules: ["Bash(npm test)"], harmless: true }).applied()).toEqual([]);
  });
});

describe("worker processes", () => {
  it("the live ones get the new list; a plugin's and an ended one do not", () => {
    const adapter = new ClaudeWorkerAdapter(foreign({}), () => { throw new Error("none is made"); });
    const proc = (isRunning: boolean, pluginStarted: boolean) => ({ head: { running: isRunning, allow: vi.fn() }, record: { engineData: { pluginStarted } } });
    const all = [proc(true, false), proc(true, true), proc(false, false)];
    all.forEach((p, i) => (Reflect.get(adapter, "procs") as Map<string, unknown>).set(`w${i}`, p));
    adapter.allow(["Bash(make)"]);
    expect(all.map((p) => p.head.allow.mock.calls)).toEqual([[[["Bash(make)"]]], [], []]);
  });
});

describe("only the user's window may call them", () => {
  it("admin scope, never a plugin's, and no command adds an entry", () => {
    expect(USER_ONLY_COMMAND_TYPES).toEqual(["bot.alwaysAllowed", "bot.alwaysAllowed.remove", "tickets.pane", "devInstall.view", "devInstall.install", "machinePrompts.get", "machinePrompts.set"]);
    // machinePrompts.* has its own refusal words (machine-prompts.test.ts).
    for (const type of USER_ONLY_COMMAND_TYPES.filter((name) => !name.startsWith("machinePrompts."))) {
      expect(RENDERER_COMMANDS.has(type)).toBe(true);
      const installs = type.startsWith("devInstall.");
      expect(COMMAND_SCOPES[type]).toBe(installs ? "machine" : type === "tickets.pane" ? "manage" : "admin");
      expect(CommandTypeEnum.options).not.toContain(type);
      // Declared and granted by name, and it is still refused.
      const row = foreign<Parameters<typeof grantAllows>[0]>({ name: "my.plugin", builtin: false, enabled: true, codeHash: "a".repeat(64), author: "user",
        manifest: { tier: "write", reads: [], requests: [type], owns: [], provides: [], requires: [], uses: [], clients: [], needsShell: [] },
        grants: { ["a".repeat(64)]: { tier: "write", reads: [], requests: [type], grantedBy: "user", at: 1 } } });
      const command = fakeCommand({ type, botId: "main", entry: "Edit" });
      expect(grantAllows(row, { plugin: "my.plugin", codeHash: "a".repeat(64) }, command, "this Mac"))
        .toEqual({ ok: false, detail: installs ? "Updates are installed only by the user in this machine's window." : "Always allowed entries are managed only by the user in this machine's window." });
    }
    expect(COMMAND_ROUTES["bot.alwaysAllowed"].kind).toBe("read");
    expect(COMMAND_ROUTES["bot.alwaysAllowed.remove"].kind).toBe("legacy");
    expect(READ_COMMANDS.has("bot.alwaysAllowed")).toBe(true);
    expect(READ_COMMANDS.has("bot.alwaysAllowed.remove")).toBe(false);
    expect(Object.keys(COMMAND_SCOPES).filter((type) => /alwaysAllowed/.test(type))).toEqual(["bot.alwaysAllowed", "bot.alwaysAllowed.remove"]);
    const parse = (cmd: unknown) => parseInbound({ v: PROTOCOL_VERSION, id: "x", cmd }).ok;
    expect(parse({ type: "bot.alwaysAllowed.remove", botId: "main", entry: "Edit" })).toBe(true);
    expect(parse({ type: "bot.alwaysAllowed.remove", botId: "main", entry: "" })).toBe(false);
    expect(parse({ type: "bot.alwaysAllowed.remove", botId: "main", entry: "Edit", add: true })).toBe(false);
  });
});
