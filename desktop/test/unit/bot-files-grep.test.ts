// A Claude session's Grep of a folder in a bot's own files found nothing (2026-12-18): every `<project>/.bot/` has a
// .gitignore of `*`, and Claude Code's Grep is ripgrep, which skips ignored files while walking a folder. Grep on
// `.bot/archive` said "No matches found"; on the month file, or with glob "*.md", it found 5. A PreToolUse hook gives such a
// folder search `glob: "*"` (ripgrep's globs override its ignore rules), on every non-harmless Claude session.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BOT_FILES_GREP_HOOK, BOT_FILES_GREP_MATCHER, botFilesGrepDecision } from "../../src/core/agent/bot-files-grep";
import { ClaudeHead, COORDINATOR_SCOPE_HOOK, type HeadConfig } from "../../src/core/agent/head";
import { coordinatorScopeDecision } from "../../src/core/agent/coordinator-scope";
import { tempDir, until } from "../helpers";
import { foreign } from "../helpers/typed-fakes";

const pre = (tool_name: string, tool_input: unknown) => ({ hook_event_name: "PreToolUse", tool_name, tool_input });
type HookOutput = { hookSpecificOutput?: { hookEventName?: string; permissionDecision?: string; updatedInput?: Record<string, unknown> } };
const out = (decision: unknown) => foreign<HookOutput>(decision).hookSpecificOutput;
const updated = (decision: unknown) => out(decision)?.updatedInput;
/** One line the head wrote to claude's stdin, as far as these tests read it. */
type Written = { request?: { hooks?: { PreToolUse?: { matcher: string; hookCallbackIds?: string[] }[] } }; response?: { request_id?: string; response?: unknown } };

/** A project as the app leaves it: `.bot/` with its `*` .gitignore, the archive, a sub bot's archive, artifacts and a worktree. */
function project() {
  const root = realpathSync.native(tempDir("bot-files-grep"));
  const bot = join(root, ".bot");
  for (const dir of ["archive", "artifacts", "sub-bots/s1/archive", "worktrees/w1/src"]) mkdirSync(join(bot, dir), { recursive: true });
  writeFileSync(join(bot, ".gitignore"), "*\n");
  writeFileSync(join(bot, "archive", "2026-12.md"), "[2026-12-18 10:00] User: 改成單純 grep\n");
  writeFileSync(join(bot, "memory.md"), "# memory\n");
  return { root, bot };
}

describe("botFilesGrepDecision", () => {
  it("gives a Grep of the chat archive folder glob \"*\" and keeps every other field, with no permission decision", () => {
    const { root, bot } = project();
    for (const path of [join(bot, "archive"), ".bot/archive", ".bot/archive/", "  .bot/archive  "]) {
      const input = { pattern: "單純 grep", path, output_mode: "content", "-n": true };
      const decision = botFilesGrepDecision(pre("Grep", input), root);
      expect(out(decision)?.hookEventName).toBe("PreToolUse");
      expect(updated(decision)).toEqual({ ...input, glob: "*" });
      expect(out(decision)?.permissionDecision).toBeUndefined(); // the permission flow and the coordinator scope still decide
    }
  });

  it("does the same for the other folders of a bot's files: artifacts, a sub bot's archive, and no path from inside one", () => {
    const { root, bot } = project();
    expect(updated(botFilesGrepDecision(pre("Grep", { pattern: "x", path: join(bot, "artifacts") }), root))).toMatchObject({ glob: "*" });
    expect(updated(botFilesGrepDecision(pre("Grep", { pattern: "x", path: join(bot, "sub-bots", "s1", "archive") }), root))).toMatchObject({ glob: "*" });
    expect(updated(botFilesGrepDecision(pre("Grep", { pattern: "x" }), join(bot, "archive")))).toEqual({ pattern: "x", glob: "*" });
  });

  it("follows a symlinked folder to where it really is", () => {
    const { root, bot } = project();
    const link = join(root, "archive-link");
    symlinkSync(join(bot, "archive"), link);
    expect(updated(botFilesGrepDecision(pre("Grep", { pattern: "x", path: link }), root))).toMatchObject({ glob: "*" });
  });

  it("leaves alone the .bot folder itself and anything in or holding worktrees (the glob would bring in node_modules)", () => {
    const { root, bot } = project();
    for (const path of [bot, join(bot, "worktrees"), join(bot, "worktrees", "w1"), join(bot, "worktrees", "w1", "src")]) {
      expect(botFilesGrepDecision(pre("Grep", { pattern: "x", path }), root), path).toEqual({});
    }
    mkdirSync(join(bot, "sub-bots", "s1", "worktrees"), { recursive: true });
    expect(botFilesGrepDecision(pre("Grep", { pattern: "x", path: join(bot, "sub-bots", "s1") }), root)).toEqual({});
  });

  it("leaves alone a .bot folder itself even when it holds no worktrees/ yet", () => {
    const root = realpathSync.native(tempDir("bot-files-grep-bare"));
    const bot = join(root, ".bot");
    mkdirSync(join(bot, "archive"), { recursive: true });
    writeFileSync(join(bot, ".gitignore"), "*\n");
    expect(botFilesGrepDecision(pre("Grep", { pattern: "x", path: bot }), root)).toEqual({});
    expect(botFilesGrepDecision(pre("Grep", { pattern: "x" }), bot)).toEqual({});
    // Its folders still get the glob.
    expect(updated(botFilesGrepDecision(pre("Grep", { pattern: "x", path: join(bot, "archive") }), root))).toMatchObject({ glob: "*" });
  });

  it("leaves alone a file (ripgrep searches a named file even when ignored), a folder outside .bot, and a path that is not there", () => {
    const { root, bot } = project();
    expect(botFilesGrepDecision(pre("Grep", { pattern: "x", path: join(bot, "archive", "2026-12.md") }), root)).toEqual({});
    expect(botFilesGrepDecision(pre("Grep", { pattern: "x", path: join(bot, "memory.md") }), root)).toEqual({});
    expect(botFilesGrepDecision(pre("Grep", { pattern: "x", path: root }), root)).toEqual({});
    expect(botFilesGrepDecision(pre("Grep", { pattern: "x" }), root)).toEqual({});
    expect(botFilesGrepDecision(pre("Grep", { pattern: "x", path: join(bot, "gone") }), root)).toEqual({});
  });

  it("keeps the call's own glob or type", () => {
    const { root, bot } = project();
    const path = join(bot, "archive");
    expect(botFilesGrepDecision(pre("Grep", { pattern: "x", path, glob: "*.md" }), root)).toEqual({});
    expect(botFilesGrepDecision(pre("Grep", { pattern: "x", path, type: "md" }), root)).toEqual({});
    // An empty one is none.
    expect(updated(botFilesGrepDecision(pre("Grep", { pattern: "x", path, glob: " " }), root))).toMatchObject({ glob: "*" });
  });

  it("answers only a PreToolUse Grep with an object input, own properties only", () => {
    const { root, bot } = project();
    const path = join(bot, "archive");
    expect(botFilesGrepDecision(pre("Read", { file_path: path }), root)).toEqual({});
    expect(botFilesGrepDecision({ hook_event_name: "PostToolUse", tool_name: "Grep", tool_input: { pattern: "x", path } }, root)).toEqual({});
    expect(botFilesGrepDecision(pre("Grep", null), root)).toEqual({});
    expect(botFilesGrepDecision(pre("Grep", [path]), root)).toEqual({});
    expect(botFilesGrepDecision(undefined, root)).toEqual({});
    expect(updated(botFilesGrepDecision(pre("Grep", Object.assign(Object.create({ glob: "*.md" }), { pattern: "x", path })), root))).toMatchObject({ glob: "*" });
  });
});

describe("the hook on a Claude session", () => {
  const base: HeadConfig = { command: "claude", cwd: "/tmp", sessionId: "s", resume: false, allowedTools: ["Read", "Grep"] };
  function transport(config: Partial<HeadConfig>) {
    const writes: Written[] = [];
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    child.stdin.on("data", (chunk) => { for (const line of String(chunk).split("\n").filter(Boolean)) writes.push(JSON.parse(line)); });
    const head = new ClaudeHead({ ...base, ...config }, { onItem() {}, onExit() {} },
      foreign<ConstructorParameters<typeof ClaudeHead>[2]>({ platform: "test", verified: true, spawn: () => ({ pid: 1, child, terminate: async () => ({ killed: [], forced: false }) }) }));
    head.start();
    return { writes, receive: (value: unknown) => child.stdout.write(JSON.stringify(value) + "\n"), answered: (id: string) => until(() => writes.find((w) => w.response?.request_id === id), { what: `the hook answer ${id}` }) };
  }

  it("is registered for Grep in the initialize of every non-harmless session, and answers with glob \"*\" for the archive folder", async () => {
    const { root, bot } = project();
    const scope = { own: bot };
    for (const config of [{ cwd: root }, { cwd: root, coordinatorScope: scope }, { cwd: join(bot, "worktrees", "w1"), allowedTools: ["Read"] }]) {
      const t = transport(config);
      const hooks = t.writes[0]?.request?.hooks?.PreToolUse ?? [];
      expect(hooks.find((h) => h.hookCallbackIds?.includes(BOT_FILES_GREP_HOOK))).toEqual({ matcher: BOT_FILES_GREP_MATCHER, hookCallbackIds: [BOT_FILES_GREP_HOOK] });
      const input = pre("Grep", { pattern: "單純 grep", path: join(bot, "archive") });
      t.receive({ type: "control_request", request_id: "g1", request: { subtype: "hook_callback", callback_id: BOT_FILES_GREP_HOOK, input } });
      expect(updated((await t.answered("g1")).response?.response)).toEqual({ pattern: "單純 grep", path: join(bot, "archive"), glob: "*" });
    }
  });

  it("resolves a relative path against the session's folder", async () => {
    const { root } = project();
    const t = transport({ cwd: root });
    t.receive({ type: "control_request", request_id: "g2", request: { subtype: "hook_callback", callback_id: BOT_FILES_GREP_HOOK, input: pre("Grep", { pattern: "x", path: ".bot/archive" }) } });
    expect(updated((await t.answered("g2")).response?.response)).toEqual({ pattern: "x", path: ".bot/archive", glob: "*" });
  });

  it("still leaves the coordinator scope to deny: the hook adds only the glob, and the scope denies the same call outside its files", () => {
    const { root, bot } = project();
    const other = project();
    const input = pre("Grep", { pattern: "x", path: join(other.bot, "archive") });
    expect(updated(botFilesGrepDecision(input, root))).toMatchObject({ glob: "*" });
    expect(out(coordinatorScopeDecision(input, { own: bot }, root))?.permissionDecision).toBe("deny");
  });

  it("is not registered for a harmless (test) session", () => {
    const t = transport({ harmless: true });
    expect(JSON.stringify(t.writes[0]?.request?.hooks ?? {})).not.toContain(BOT_FILES_GREP_HOOK);
    expect(COORDINATOR_SCOPE_HOOK).not.toBe(BOT_FILES_GREP_HOOK);
  });
});
