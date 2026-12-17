// A head that coordinates app-managed workers does not do the work itself (the user, 2026-12-17: "拿掉 Bash、Read、Grep、Glob，
// 只能派工"): no shell, no Glob, and Read, Grep, Write and Edit on its own files alone. Held by the engine's tools, per engine
// (coordinator-scope.ts); workers keep every tool.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeHead, COORDINATOR_SCOPE_HOOK, headArguments, type HeadConfig } from "../../src/core/agent/head";
import { COORDINATOR_DENIED, claudeCoordinatorScope, codexReadScope, coordinatorScopeDecision, type CoordinatorScope } from "../../src/core/agent/coordinator-scope";
import { workspaceRead } from "../../src/core/app-tools/read";
import { CodexThreads, MANAGED_TOOL_SIGNATURE } from "../../src/core/agent/codex";
import { agy15AllowedTools } from "../../src/core/agent/agy-worker-policy";
import { ENGINE_CAPABILITIES } from "../../src/core/agent/capabilities";
import { ENGINES } from "../../src/core/heads";
import { MAINTAINER_ID } from "../../src/core/store/records";
import { claudeHarness } from "../claude-workers-fake";
import { whenEmitted } from "../helpers/wait-d";
import { tempDir, until } from "../helpers";
import { CoreHarness, MAIN } from "../core-harness";

const hook = (tool_name: string, tool_input: Record<string, unknown>) => ({ hook_event_name: "PreToolUse", tool_name, tool_input });
const denied = (decision: Record<string, unknown>) => (decision as any).hookSpecificOutput?.permissionDecision === "deny";
const flag = (args: string[], name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

/** A project at `<root>/project` with its .bot, a source file, a worktree, a skill folder and a link out of .bot. */
function world() {
  const root = mkdtempSync(join(tmpdir(), "botling-coordinator-"));
  const project = join(root, "project"), bot = join(project, ".bot");
  mkdirSync(join(bot, "archive"), { recursive: true });
  mkdirSync(join(bot, "worktrees", "fix", "src"), { recursive: true });
  mkdirSync(join(project, "src"), { recursive: true });
  mkdirSync(join(root, "plugin", "skills"), { recursive: true });
  writeFileSync(join(bot, "memory.md"), "memory");
  writeFileSync(join(bot, "worktrees", "fix", "src", "a.ts"), "code");
  writeFileSync(join(project, "src", "a.ts"), "code");
  symlinkSync(join(project, "src"), join(bot, "src-link"));
  return { root, project, bot, skill: join(root, "plugin") };
}

describe("a coordinating Claude head's scope", () => {
  const w = world();
  const scope: CoordinatorScope = { own: w.bot, reads: [], writes: [], skills: [w.skill] };
  const decide = (tool: string, input: Record<string, unknown>, s: CoordinatorScope = scope) => coordinatorScopeDecision(hook(tool, input), s, w.project);

  it.each([
    ["Bash", { command: "ls" }],
    ["Monitor", { command: "tail -f x" }],
    ["Glob", { pattern: "**/*.ts" }],
    ["LSP", { operation: "hover" }],
    ["Read", { file_path: "src/a.ts" }],
    ["Read", { file_path: join("/", "etc", "hosts") }],
    ["Read", { file_path: ".bot/worktrees/fix/src/a.ts" }],
    ["Read", { file_path: ".bot/src-link/a.ts" }],
    ["Read", { file_path: ".bot/../src/a.ts" }],
    ["Read", {}],
    ["Grep", { pattern: "x" }],
    ["Grep", { pattern: "x", path: "src" }],
    ["Grep", { pattern: "x", path: ".bot/worktrees" }],
    ["Grep", { pattern: "x", path: "plugin" }],
    ["Write", { file_path: "src/b.ts", content: "x" }],
    ["Edit", { file_path: "src/a.ts", old_string: "a", new_string: "b" }],
    ["Write", { file_path: ".bot/worktrees/fix/src/a.ts", content: "x" }],
    ["NotebookEdit", { notebook_path: "src/n.ipynb" }],
  ])("denies %s %j", (tool, input) => {
    const decision = decide(tool, input);
    expect(denied(decision)).toBe(true);
    expect((decision as any).hookSpecificOutput.permissionDecisionReason).toBe(COORDINATOR_DENIED(w.bot));
  });

  it.each([
    ["Read", { file_path: ".bot/memory.md" }],
    ["Read", { file_path: "PLACEHOLDER_SKILL" }],
    ["Grep", { pattern: "x", path: ".bot/archive" }],
    ["Grep", { pattern: "x", path: ".bot" }],
    ["Write", { file_path: ".bot/memory.md", content: "x" }],
    ["Write", { file_path: ".bot/artifacts/new/report.md", content: "x" }],
    ["Edit", { file_path: ".bot/memory.md", old_string: "a", new_string: "b" }],
    ["WebSearch", { query: "x" }],
    ["mcp__botling__app_handoff", { instructions: "x" }],
  ])("allows %s %j", (tool, input) => {
    const args = input.file_path === "PLACEHOLDER_SKILL" ? { file_path: join(w.skill, "skills", "SKILL.md") } : input;
    expect(decide(tool, args)).toEqual({});
  });

  it("the main bot reads each project's .bot and writes their inbox, nothing else there", () => {
    const main = join(w.root, "main");
    mkdirSync(main, { recursive: true });
    const s = claudeCoordinatorScope({ id: "m", role: "main", folder: main }, { addDirs: [w.bot], pluginDirs: [w.skill] })!;
    const at = (tool: string, input: Record<string, unknown>) => coordinatorScopeDecision(hook(tool, input), s, main);
    expect(at("Read", { file_path: join(w.bot, "memory.md") })).toEqual({});
    expect(at("Grep", { pattern: "x", path: w.bot })).toEqual({});
    expect(at("Write", { file_path: join(w.bot, "inbox.md"), content: "x" })).toEqual({});
    expect(at("Write", { file_path: join(main, "memory.md"), content: "x" })).toEqual({});
    expect(at("Grep", { pattern: "x" })).toEqual({});
    expect(denied(at("Write", { file_path: join(w.bot, "memory.md"), content: "x" }))).toBe(true);
    expect(denied(at("Read", { file_path: join(w.project, "src", "a.ts") }))).toBe(true);
    expect(denied(at("Grep", { pattern: "x", path: w.skill }))).toBe(true);
  });

  it("is made for every coordinating bot, and not for Maintainer or a bot that works itself", () => {
    const config = { addDirs: ["/p/.bot"], pluginDirs: ["/plugins/a"] };
    expect(claudeCoordinatorScope({ id: "p", role: "manager", folder: "/p" }, config)).toEqual({ own: "/p/.bot", reads: [], writes: [], skills: ["/plugins/a"] });
    expect(claudeCoordinatorScope({ id: "s", role: "bot", folder: "/p" }, config)).toMatchObject({ own: "/p/.bot" });
    expect(claudeCoordinatorScope({ id: "m", role: "main", folder: "/main" }, config)).toEqual({ own: "/main", reads: ["/p/.bot"], writes: ["/p/.bot/inbox.md"], skills: ["/plugins/a"] });
    expect(claudeCoordinatorScope({ id: MAINTAINER_ID, role: "manager", folder: "/lib" }, config)).toBeNull();
    expect(claudeCoordinatorScope({ id: "p", role: "manager", folder: "/p", delegation: "onRequest" }, config)).toBeNull();
  });
});

describe("a coordinating Claude head's launch", () => {
  const base: HeadConfig = { command: "claude", cwd: "/p", sessionId: "s", resume: false, allowedTools: ["Read", "Bash", "Glob", "Grep", "Write"] };
  const scope: CoordinatorScope = { own: "/p/.bot" };

  it("takes away the shell, Glob and LSP; a head without a scope or a harmless one keeps its tools", () => {
    const args = headArguments({ ...base, coordinatorScope: scope });
    expect(flag(args, "--disallowedTools")!.split(",")).toEqual(expect.arrayContaining(["Bash", "Monitor", "Glob", "LSP"]));
    expect(flag(args, "--allowedTools")!.split(",")).toEqual(["Read", "Grep", "Write"]);
    for (const config of [base, { ...base, coordinatorScope: null }, { ...base, coordinatorScope: scope, harmless: true }]) {
      expect(flag(headArguments(config), "--disallowedTools") ?? "").not.toContain("Bash");
    }
  });

  function transport(config: Partial<HeadConfig>) {
    const writes: any[] = [];
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    child.stdin.on("data", (chunk) => { for (const line of String(chunk).split("\n").filter(Boolean)) writes.push(JSON.parse(line)); });
    const head = new ClaudeHead({ ...base, cwd: mkdtempSync(join(tmpdir(), "botling-coordinator-head-")), ...config }, { onItem() {}, onExit() {} },
      { platform: "test", verified: true, spawn: () => ({ pid: 1, child, terminate: async () => ({ killed: [], forced: false }) }) } as any);
    head.start();
    const ask = async (id: string, tool_name: string, tool_input: Record<string, unknown>) => {
      child.stdout.write(JSON.stringify({ type: "control_request", request_id: id, request: { subtype: "hook_callback", callback_id: COORDINATOR_SCOPE_HOOK, input: hook(tool_name, tool_input) } }) + "\n");
      await whenEmitted(child.stdin, "data", () => writes.some((w) => w.response?.request_id === id), { what: `the answer to ${id}` });
      return writes.find((w) => w.response?.request_id === id).response.response;
    };
    return { writes, ask };
  }

  it("registers the scope hook before any input, not for a head without a scope or a harmless one", () => {
    const t = transport({ coordinatorScope: scope });
    expect(t.writes[0].request).toMatchObject({ subtype: "initialize",
      hooks: { PreToolUse: expect.arrayContaining([{ matcher: "^(Bash|Monitor|Glob|LSP|Read|Grep|Write|Edit|MultiEdit|NotebookEdit)$", hookCallbackIds: [COORDINATOR_SCOPE_HOOK] }]) } });
    expect(JSON.stringify(transport({}).writes)).not.toContain(COORDINATOR_SCOPE_HOOK);
    expect(JSON.stringify(transport({ coordinatorScope: scope, harmless: true }).writes)).not.toContain(COORDINATOR_SCOPE_HOOK);
  });

  it("answers the hook: a read outside its own files is denied, one inside goes on", async () => {
    const w = world();
    const t = transport({ coordinatorScope: { own: w.bot }, cwd: w.project });
    expect(denied(await t.ask("h1", "Read", { file_path: join(w.project, "src", "a.ts") }))).toBe(true);
    expect(denied(await t.ask("h2", "Bash", { command: "cat src/a.ts" }))).toBe(true);
    expect(await t.ask("h3", "Read", { file_path: join(w.bot, "memory.md") })).toEqual({});
  });

  it("a bot's Claude workers keep every tool, whatever the coordinator's base carries", async () => {
    const h = claudeHarness(undefined, { base: { command: "claude", cwd: "/elsewhere", sessionId: "coordinator", resume: true, allowedTools: ["Read", "Bash"], coordinatorScope: scope } });
    await h.workers.tool("app_handoff", { instructions: "Read the code" });
    const config = h.heads[0]!.config as HeadConfig;
    expect(config.coordinatorScope ?? null).toBeNull();
    expect(flag(headArguments(config), "--disallowedTools") ?? "").not.toMatch(/\b(Bash|Glob)\b/);
    expect(flag(headArguments(config), "--allowedTools")).toContain("Bash");
    await h.workers.close();
  });
});

describe("the main bot's Claude head, through the core", () => {
  const harnesses: CoreHarness[] = [];
  afterEach(async () => {
    for (const harness of harnesses.splice(0)) if (harness.child.exitCode === null && harness.child.signalCode === null) await harness.kill("SIGKILL");
  });

  it("starts with no shell and no Glob", async () => {
    const dir = tempDir("coordinator-core");
    mkdirSync(dir, { recursive: true });
    const args = join(dir, "claude-args.log");
    const c = new CoreHarness(dir, { FAKE_CLAUDE_ARGS: args, FAKE_CLAUDE_INPUT: join(dir, "claude-input.log"), BOTLING_ROUTINE_TICK_MS: "0", BOTLING_COMPONENT_SCAN_MS: "0" });
    harnesses.push(c);
    const { turnId } = await c.call({ type: "chat.send", botId: MAIN, text: "hi" });
    await until(() => c.of("turn.finished").find((e) => (e.event as any).turnId === turnId));
    const started = readFileSync(args, "utf8").trim().split("\n").map((line) => JSON.parse(line)).at(-1);
    expect(flag(started.args, "--disallowedTools")!.split(",")).toEqual(expect.arrayContaining(["Bash", "Monitor", "Glob", "LSP"]));
  });
});

describe("a coordinating Codex head's app_read", () => {
  it("reads the bot's own files, not its source or worktrees", () => {
    const w = world();
    const read = workspaceRead(w.project, ".bot");
    expect(read({ path: ".bot/memory.md" })).toEqual({ success: true, payload: { text: "memory", next_offset: null } });
    expect(read({ path: join(w.bot, "memory.md") }).success).toBe(true);
    expect(read({ path: ".bot" }).success).toBe(true);
    for (const path of ["src/a.ts", ".", ".bot/worktrees/fix/src/a.ts", ".bot/worktrees", ".bot/src-link/a.ts", join(w.project, "src", "a.ts")]) {
      expect(read({ path }).success, path).toBe(false);
    }
    // Maintainer's (no scope) reads its whole folder, as before.
    expect(workspaceRead(w.project)({ path: "src/a.ts" }).success).toBe(true);
  });

  it("the main bot's reads its own folder, but not worktrees", () => {
    const w = world();
    const read = workspaceRead(w.bot, null);
    expect(read({ path: "memory.md" }).success).toBe(true);
    expect(read({ path: "worktrees/fix/src/a.ts" }).success).toBe(false);
  });

  it("is scoped for every bot but Maintainer", () => {
    expect(codexReadScope({ id: "p", role: "manager", folder: "/p" })).toEqual({ base: "/p", within: ".bot" });
    expect(codexReadScope({ id: "p", role: "manager", folder: "/p", delegation: "onRequest" })).toEqual({ base: "/p", within: ".bot" });
    expect(codexReadScope({ id: "m", role: "main", folder: "/main" })).toEqual({ base: "/main", within: null });
    expect(codexReadScope({ id: MAINTAINER_ID, role: "manager", folder: "/lib" })).toBeNull();
  });

  it("a thread stamped with the old app_read text still resumes", () => {
    const threads = new CodexThreads(tempDir("codex-old-read-text"));
    const tools = JSON.parse(MANAGED_TOOL_SIGNATURE).map((tool: any) => tool.name !== "app_read" ? tool : { ...tool,
      description: "Read a UTF-8 text file or list one level of a directory in this bot's working folder. Use this to inspect the workspace directly. Files up to 1 MiB return at most 4096 Unicode characters per call. Directory entries are capped at 100 and may be truncated. Paths must stay in this folder after resolving symlinks. Secret-like names are blocked.",
      inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, path: { ...tool.inputSchema.properties.path,
        description: "A path relative to this bot's working folder, or an absolute path inside that folder. Use . to list the folder itself." } } } });
    threads.save("t", "s");
    writeFileSync(join(threads.folder, "s.managed"), JSON.stringify({ thread: "t", tools: JSON.stringify(tools) }));
    expect(threads.isManaged("s", "t")).toBe(true);
    expect(MANAGED_TOOL_SIGNATURE).toContain("its .bot folder");
  });
});

describe("what each engine holds", () => {
  it("Claude and Codex keep a coordinator's reads to its own files; Antigravity's ACP 1.5 head keeps read_file for preview images", () => {
    expect(ENGINES.map((e) => ENGINE_CAPABILITIES[e].coordinatorReadsScoped)).toEqual([true, true, false]);
    expect(agy15AllowedTools({ worker: false, full: false })).toEqual(["finish", "call_mcp_tool", "read_file"]);
  });
});
