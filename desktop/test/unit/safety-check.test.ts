// Claude Code's own safety checks ask even with --permission-mode bypassPermissions (claude 2.1.311: an `rm` on a
// variable that may be empty, after a `cd`). The request says so (`decision_reason_type: "safetyCheck"`), and the
// card has to say it too: the user chose bypass, so a bare "Wants to use Bash" reads as Botling's permissions broken.
// The answer stays the user's (the CLI marks it `classifier_approvable: false`), and no Always allow is offered
// (`suppress_always_allow_rule`).
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Bot } from "../../src/core/bot";
import { ClaudeHead } from "../../src/core/agent/head";
import { parseLine, type StreamItem } from "../../src/core/agent/stream";
import { ProcessLedger } from "../../src/core/process/ledger";
import { removalCheck } from "../../src/core/agent/safety-check";
import { ClaudeStreamEvents } from "../../src/core/agent/claude-worker-events";
import { mainProfile } from "../../src/core/store/workspace";
import { botPrompts } from "../../src/core/prompts";
import { tempDir } from "../helpers";

const COMMAND = "cd /work/04-會議/slides\nD=/private/tmp/pg; rm -f $D/*; ls $D";
const REASON = "Dangerous rm operation on possibly-empty variable path: $D/* in `rm -f $D/*` (rewrite it as \"${D:?}\"/* or use a literal path)";
// As claude 2.1.311 sent it to a bypassPermissions head with `--permission-prompt-tool stdio` (a native subagent's adds agent_id).
const REQUEST = { type: "control_request", request_id: "187888ac-3f29-45dc-abb4-0d46dd89c860", request: {
  subtype: "can_use_tool", tool_name: "Bash", display_name: "Bash", input: { command: COMMAND, description: "Rebuild and render pages" },
  description: "Rebuild and render pages", permission_suggestions: [], decision_reason: REASON, decision_reason_type: "safetyCheck",
  classifier_approvable: false, tool_use_id: "toolu_01EPELGKvJTzg9f3TbpoGVxT", suppress_always_allow_rule: true,
} };

describe("Claude Code's safety check in the stream", () => {
  it("keeps the reason and that no always rule may cover it", () => {
    expect(parseLine(JSON.stringify(REQUEST))).toEqual([{ kind: "permission", requestId: REQUEST.request_id, tool: "Bash", summary: COMMAND,
      input: { command: COMMAND, description: "Rebuild and render pages" }, safetyCheck: REASON, noAlways: true }]);
  });

  it("leaves an ordinary request as it was", () => {
    const plain = { ...REQUEST, request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" } } };
    expect(parseLine(JSON.stringify(plain))).toEqual([{ kind: "permission", requestId: REQUEST.request_id, tool: "Bash", summary: "ls", input: { command: "ls" } }]);
  });
});

describe("the card for a safety check", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

  function harness() {
    const dir = tempDir("safety-check");
    const profile = mainProfile(dir);
    mkdirSync(profile.storeDir, { recursive: true });
    writeFileSync(join(profile.storeDir, "bot.json"), JSON.stringify({ engine: "claude" }));
    const bot = new Bot({ profile, deferStartup: true,
      ledger: new ProcessLedger(join(dir, "ledger.json")),
      headConfig() { throw new Error("No CLI needed"); },
      prompts: () => botPrompts({ profile, engine: "claude" }),
      emit() {}, log() {},
      approvalTimeoutMs: 60_000, idleMs: 60_000, interruptGraceMs: 10,
    });
    const head = new ClaudeHead({ command: process.execPath, cwd: dir, sessionId: "s", resume: false, allowedTools: [] }, { onItem() {}, onExit() {} });
    head.running = true;
    (bot as any).head = head;
    vi.spyOn(head, "send").mockImplementation(() => {});
    const answer = vi.spyOn(head, "answer").mockImplementation(() => {});
    const cards = () => (bot as any).records.filter((record: any) => record.permissionTool);
    cleanups.push(async () => { head.running = false; await bot.shutdown({ tidy: false }); });
    return { bot, head, answer, cards };
  }
  const asked = () => parseLine(JSON.stringify(REQUEST))[0] as Extract<StreamItem, { kind: "permission" }>;

  it("says Claude Code's safety check asks even with permissions bypassed, why, and offers no Always allow", () => {
    const h = harness();
    (h.bot as any).ask(h.head, asked(), null);
    const card = h.cards()[0];
    expect(card.text).toBe(`Wants to use \`Bash\`:\n\n~~~\n${COMMAND}\n~~~\n\nClaude Code's own safety check asks about this even when permissions are bypassed: ${REASON}`);
    expect(card.choices.map((choice: any) => choice.action)).toEqual(["allowOnce", "deny"]);
    expect(h.bot.choose(card.id, 0)).toEqual({ accepted: true });
    expect(h.answer).toHaveBeenCalledWith(REQUEST.request_id, true, REQUEST.request.input, undefined);
  });

  it("is the same for an app-managed worker's request, answered to that worker", () => {
    const h = harness();
    const worker = vi.fn();
    (h.bot as any).claudeWorkerHost = { answer: worker, close: async () => {} };
    const requestId = `worker:${"a".repeat(8)}-aaaa-aaaa-aaaa-${"a".repeat(12)}:1:${REQUEST.request_id}`;
    (h.bot as any).onWorkerOutput({ ...asked(), requestId, workerId: "a".repeat(8) + "-aaaa-aaaa-aaaa-" + "a".repeat(12) });
    const card = h.cards()[0];
    expect(card.text).toContain(`Claude Code's own safety check asks about this even when permissions are bypassed: ${REASON}`);
    expect(card.choices.map((choice: any) => choice.action)).toEqual(["allowOnce", "deny"]);
    expect(h.bot.choose(card.id, 1)).toEqual({ accepted: true });
    expect(worker).toHaveBeenCalledWith(requestId, false, REQUEST.request.input, expect.any(String));
  });
});

// The four reasons seen in the user's chats (2026-12-10 to 24), and one claude does not say today.
const DANGER = "Dangerous rm operation on possibly-empty variable path: $S/$1/k*.png in `rm -f $S/$1/k*.png` (bind $1 and rewrite its $S as \"${S:?}\" or use a literal path)";
const UNSURE = "Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal. Read the command, and don't go ahead if you can't tell what it does.";
const NOT_RULED_OUT = "Dangerous rm operation not ruled out — the shell may read this command differently than it was parsed";
const UNCHECKED = "This shell -c script runs rm and could not be checked";
const UNKNOWN = "This removal looks odd to us";

describe("which of claude's reasons is a removal the app can answer", () => {
  it.each([
    [DANGER, "dangerous"],
    ["Dangerous rmdir operation on critical path: /", "dangerous"],
    ["Dangerous rm operation detected: the target is the output of a command substitution (`$(...)` or backticks) and cannot be checked before the command runs.", "dangerous"],
    ["Dangerous rm operation in a shell -c script: its target is built from a variable or command output known only when it runs", "dangerous"],
    [UNSURE, "unread"], [NOT_RULED_OUT, "unread"], [UNCHECKED, "unread"],
    ["This command could not be checked for dangerous rm operations: the shell may read it differently than it was parsed.", "unread"],
    [UNKNOWN, null],
    ["A permission rule denies a command inside this shell -c script, so Claude Code could not check it for dangerous removals.", null],
    ["Claude requested permissions to edit /p/.claude/settings.json which is a sensitive file.", null],
    [`Note: ${UNCHECKED}`, null],
  ])("%s → %s", (reason, kind) => expect(removalCheck(reason)).toBe(kind));
});

describe("what a Claude process marks as full permission", () => {
  const marked = (config: { bypassPermissions?: boolean; harmless?: boolean }) => {
    const onItem = vi.fn();
    const head = new ClaudeHead({ command: process.execPath, cwd: "/", sessionId: "s", resume: false, allowedTools: [], ...config }, { onItem, onExit() {} });
    (head as any).line(JSON.stringify(REQUEST));
    return onItem.mock.calls.map(([item]) => item).find((item) => item.kind === "permission").fullPermission;
  };
  it("only one that runs with permissions bypassed, and never a harmless one", () => {
    expect(marked({ bypassPermissions: true })).toBe(true);
    expect(marked({ bypassPermissions: false })).toBeUndefined();
    expect(marked({})).toBeUndefined();
    expect(marked({ bypassPermissions: true, harmless: true })).toBeUndefined();
  });

  it("a worker's event carries the mark on", () => {
    const item = { kind: "permission" as const, requestId: "r", tool: "Bash", summary: "", input: {}, safetyCheck: DANGER };
    expect(new ClaudeStreamEvents().event({ ...item, fullPermission: true })).toMatchObject({ fullPermission: true });
    expect(new ClaudeStreamEvents().event(item)).not.toHaveProperty("fullPermission");
  });
});

describe("full permission answers a removal check without a card", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

  function harness() {
    const dir = tempDir("safety-answer");
    const profile = mainProfile(dir);
    mkdirSync(profile.storeDir, { recursive: true });
    writeFileSync(join(profile.storeDir, "bot.json"), JSON.stringify({ engine: "claude" }));
    const log = vi.fn();
    const bot = new Bot({ profile, deferStartup: true,
      ledger: new ProcessLedger(join(dir, "ledger.json")),
      headConfig() { throw new Error("No CLI needed"); },
      prompts: () => botPrompts({ profile, engine: "claude" }),
      emit() {}, log,
      approvalTimeoutMs: 60_000, idleMs: 60_000, interruptGraceMs: 10,
    });
    const head = { running: true, answer: vi.fn() };
    const worker = vi.fn();
    (bot as any).claudeWorkerHost = { answer: worker, close: async () => {} };
    const cards = () => (bot as any).records.filter((record: any) => record.permissionTool);
    const logged = () => log.mock.calls.map((call) => call.join(" ")).filter((line) => line.includes("safety check"));
    cleanups.push(async () => { await bot.shutdown({ tidy: false }); });
    const ask = (safetyCheck: string, turn: object | null, more: Record<string, unknown> = {}) =>
      (bot as any).ask(head, { kind: "permission", requestId: "q", tool: "Bash", summary: COMMAND, input: { command: COMMAND }, safetyCheck, noAlways: true, fullPermission: true, ...more }, turn);
    const ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const fromWorker = (safetyCheck: string, run = 1) => (bot as any).onWorkerOutput({ kind: "permission", requestId: `worker:${ID}:${run}:q`, tool: "Bash", summary: COMMAND,
      input: { command: COMMAND }, workerId: ID, safetyCheck, noAlways: true, fullPermission: true });
    return { bot, head, worker, cards, logged, ask, fromWorker, ID };
  }
  const turn = () => ({ open: true, origin: "user" });
  const sentBack = [false, { command: COMMAND }, expect.stringContaining(DANGER)] as const;

  it("sends a dangerous removal back with the reason and how to rewrite it, and logs it", () => {
    const h = harness();
    h.ask(DANGER, turn());
    expect(h.head.answer.mock.calls).toEqual([["q", ...sentBack]]);
    expect(h.head.answer.mock.calls[0]![3]).toBe(`Claude Code's safety check stopped this command: ${DANGER}\n\nNo one was asked about it. Rewrite the command so `
      + "the removal cannot reach the wrong place (guard a variable as ${VAR:?}, or use a literal path), then run it again.");
    expect(h.cards()).toEqual([]);
    expect(h.logged()).toEqual([expect.stringContaining("sent back without a card: Dangerous rm operation")]);
  });

  it.each([UNSURE, NOT_RULED_OUT, UNCHECKED])("allows once, with no rule, what the check could not read: %s", (reason) => {
    const h = harness();
    const at = turn();
    h.ask(reason, at);
    h.ask(reason, at);
    expect(h.head.answer.mock.calls).toEqual([["q", true, { command: COMMAND }], ["q", true, { command: COMMAND }]]);
    expect(h.cards()).toEqual([]);
    expect((h.bot as any).questions.alwaysAllowed).toEqual([]);
    expect(h.logged()[0]).toContain("allowed once without a card");
  });

  it("keeps the card for a reason it does not know, without the mark (setting off), and for another tool", () => {
    for (const [reason, more] of [[UNKNOWN, {}], [DANGER, { fullPermission: undefined }], [UNSURE, { fullPermission: false }], [UNSURE, { tool: "Write" }]] as const) {
      const h = harness();
      h.ask(reason, turn(), more);
      expect(h.head.answer).not.toHaveBeenCalled();
      expect(h.cards()).toHaveLength(1);
    }
  });

  it("leaves a tidying turn as it was", () => {
    const h = harness();
    h.ask(UNSURE, { open: true, origin: "tidy" });
    expect(h.head.answer.mock.calls).toEqual([["q", false, { command: COMMAND }, "Not now: this turn only updates your memory file."]]);
  });

  it("shows the card the second time the same command is sent in a turn, even with Bash always allowed; a new turn starts over", () => {
    const h = harness();
    const at = turn();
    h.ask(DANGER, at);
    (h.bot as any).questions.alwaysAllowed.push("Bash");
    h.ask(DANGER, at);
    expect(h.head.answer).toHaveBeenCalledTimes(1);
    expect(h.cards()).toHaveLength(1);
    h.ask(DANGER, at, { input: { command: "rm -f other" } });
    h.ask(DANGER, turn());
    expect(h.head.answer).toHaveBeenCalledTimes(3);
    expect(h.cards()).toHaveLength(1);
  });

  it("answers a worker's own process the same way, per run", () => {
    const h = harness();
    h.fromWorker(DANGER);
    h.fromWorker(UNCHECKED);
    expect(h.worker.mock.calls).toEqual([[`worker:${h.ID}:1:q`, ...sentBack], [`worker:${h.ID}:1:q`, true, { command: COMMAND }, undefined]]);
    expect(h.cards()).toEqual([]);
    h.fromWorker(DANGER);
    expect(h.cards()).toHaveLength(1);
    h.fromWorker(DANGER, 2);
    expect(h.worker).toHaveBeenCalledTimes(3);
    expect(h.cards()).toHaveLength(1);
    expect(h.logged()[0]).toContain(`for worker ${h.ID}`);
  });

  it("answers a moved worker without asking its owner; what does reach the owner is a card there", () => {
    const h = harness();
    // Another bot: it has sent nothing back, so only the host's decision keeps the card a card.
    const owner = harness();
    const approval = vi.fn((_host: unknown, _id: string, item: any, head: any) => { (owner.bot as any).questions.askForWorker(head, item); return true; });
    (h.bot as any).options.agents = { movedOut: () => new Set([h.ID]), approval, retained: () => [], movedInRows: () => [] };
    h.fromWorker(DANGER);
    h.fromWorker(UNSURE);
    expect(approval).not.toHaveBeenCalled();
    expect(h.worker).toHaveBeenCalledTimes(2);
    h.fromWorker(DANGER);
    expect(approval).toHaveBeenCalledTimes(1);
    expect(h.worker).toHaveBeenCalledTimes(2);
    expect(owner.cards()).toHaveLength(1);
    expect(h.cards()).toEqual([]);
  });
});
