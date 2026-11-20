// M4a: the engine layer of Claude's heads and workers (src/core/agent/engine-layer.ts): the user's own Claude layer is not read,
// only the app's MCP server (and the plugins') is, the engine tools Botling never uses and the Artifact tool are off, and only a
// haiku worker a handoff designates keeps Artifact. A trial for the folders of settings `promptLayout.v2`; M8 flips the default.
// Claude only (L-023): Codex and Antigravity have their own isolation and get none of these flags.
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import { ClaudeHead, headArguments, type HeadConfig } from "../../src/core/agent/head";
import { APP_WORKERS_OFF_TOOLS, ENGINE_LAYER_DEFAULT, ENGINE_OFF_TOOLS, engineLayerCarry, engineLayerFor, isHaikuModel, pluginMcpServers, splitCarry } from "../../src/core/agent/engine-layer";
import { CARD_WORKER, CLAUDE_APP_SERVER, CLAUDE_APP_TOOLS } from "../../src/core/agent/claude-workers";
import { appTools } from "../../src/core/app-tools/registry";
import { COMMON_SKILLS_PLUGIN, claudeSkillFolders, commonSkillsRoot } from "../../src/core/plugins/engine-skills";
import { machineConfig } from "../../src/remote/agent/server";
import { RemoteClaudeHead } from "../../src/remote/head";
import { CoreSend } from "../../src/core/server/send";
import { BotHead } from "../../src/core/bot/head";
import { coreProcessOptions } from "../../src/core/core-process";
import { fromLegacyClaude, toLegacyClaude } from "../../src/core/worker-core/migrate";
import { claudeHarness } from "../claude-workers-fake";

const roots: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "botling-engine-layer-")); roots.push(dir); return dir; };
afterAll(() => { for (const dir of roots) rmSync(dir, { recursive: true, force: true }); });

const base: HeadConfig = { command: "claude", cwd: "/tmp", sessionId: "s", resume: false, allowedTools: ["Read", "Bash", "Artifact"] };
const app = { appMcp: { server: CLAUDE_APP_SERVER, tools: CLAUDE_APP_TOOLS } };
const flag = (args: string[], name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const list = (args: string[], name: string) => flag(args, name)?.split(",") ?? [];
const LAYER_FLAGS = ["--strict-mcp-config", "--setting-sources"];

/** A ClaudeHead on a fake process: what it writes to claude (as claude-app-tools.test.ts does). */
function transport(config: Partial<HeadConfig>) {
  const writes: any[] = [];
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  child.stdin.on("data", (chunk) => { for (const line of String(chunk).split("\n").filter(Boolean)) writes.push(JSON.parse(line)); });
  const head = new ClaudeHead({ ...base, ...config }, { onItem() {}, onExit() {} }, { platform: "test", verified: true, spawn: () => ({ pid: 1, child, terminate: async () => ({ killed: [], forced: false }) }) } as never);
  head.start();
  return { head, writes };
}

describe("which folders get the engine layer (settings promptLayout.v2)", () => {
  it("is on by default since M8 (ENGINE_LAYER_DEFAULT = true), with \"off\" as the escape hatch", () => {
    expect(ENGINE_LAYER_DEFAULT).toBe(true);
    expect(engineLayerFor(undefined, "/p")).toBe(true);
    expect(engineLayerFor({}, "/p")).toBe(true);
    expect(engineLayerFor({ promptLayout: {} }, "/p")).toBe(true);
    expect(engineLayerFor({ promptLayout: { v2: "off" } }, "/p")).toBe(false);
    expect(engineLayerFor({}, "/p", false)).toBe(false);
  });
  it("takes a list of folders (real paths, a trailing slash, a symlink), \"all\" and \"off\"; a malformed value is the default", () => {
    const dir = temp();
    const eeg = join(dir, "eeg"), other = join(dir, "other"), link = join(dir, "link");
    mkdirSync(eeg); mkdirSync(other); symlinkSync(eeg, link);
    const list = { promptLayout: { v2: [eeg, "", 7, "  "] } };
    expect(engineLayerFor(list, eeg)).toBe(true);
    expect(engineLayerFor(list, `${eeg}/`)).toBe(true);
    expect(engineLayerFor(list, link)).toBe(true);
    expect(engineLayerFor(list, other)).toBe(false);
    expect(engineLayerFor(list, null)).toBe(false);
    expect(engineLayerFor({ promptLayout: { v2: "all" } }, other)).toBe(true);
    expect(engineLayerFor({ promptLayout: { v2: "off" } }, eeg)).toBe(false);
    for (const bad of [7, true, { all: true }, "yes", null]) expect(engineLayerFor({ promptLayout: { v2: bad } }, eeg)).toBe(ENGINE_LAYER_DEFAULT);
    for (const bad of [["x"], "all", 3, null]) expect(engineLayerFor({ promptLayout: bad }, eeg)).toBe(ENGINE_LAYER_DEFAULT);
    // The key's own names are not folders ("constructor" is not a layout), so malformed falls back to default (false when fallback=false).
    expect(engineLayerFor({ promptLayout: { constructor: "all" } }, eeg, false)).toBe(false);
  });
  it("ignores prototype-chain v2 properties (Object.hasOwn guard)", () => {
    const eeg = "/tmp/eeg";
    expect(engineLayerFor({ promptLayout: Object.create({ v2: "off" }) }, eeg)).toBe(true);
    expect(engineLayerFor({ promptLayout: Object.create({ v2: "all" }) }, eeg, false)).toBe(false);
  });
});

describe("a head's arguments", () => {
  it("without the layer: none of its flags, nothing disallowed beyond what it had (a non-trial folder is as before)", () => {
    const plain = headArguments({ ...base, ...app, pluginDirs: ["/plug"], agentGuard: "no" });
    for (const gone of LAYER_FLAGS) expect(plain).not.toContain(gone);
    expect(list(plain, "--disallowedTools")).toEqual(["AskUserQuestion", "Agent", "Task"]);
    expect(list(plain, "--allowedTools")).toContain("Artifact");
    expect(plain).not.toContain("--settings");
    expect(headArguments({ ...base, ...app, pluginDirs: ["/plug"], agentGuard: "no", engineLayer: false })).toEqual(plain);
    // Even its carried settings and plugin servers are inert without it.
    expect(headArguments({ ...base, ...app, pluginDirs: ["/plug"], agentGuard: "no", userSettings: { autoCompactWindow: 1 }, pluginMcp: { x: {} } })).toEqual(plain);
  });
  it("with the layer: only the project's and local settings, only the named MCP servers, the engine tools and Artifact off, the common plugin dirs kept", () => {
    const args = headArguments({ ...base, ...app, pluginDirs: ["/plug/a", "/plug/b"], agentGuard: "no", engineLayer: true });
    expect(flag(args, "--setting-sources")).toBe("project,local");
    expect(args.filter((arg) => arg === "--strict-mcp-config")).toHaveLength(1);
    expect(ENGINE_OFF_TOOLS).toHaveLength(13);
    // The head keeps TaskStop; SendMessage is off with the Agent guard (the app runs the subagents).
    expect(ENGINE_OFF_TOOLS).not.toContain("TaskStop");
    expect(APP_WORKERS_OFF_TOOLS).toEqual(["SendMessage"]);
    expect(list(args, "--disallowedTools")).toEqual(["AskUserQuestion", "Agent", "Task", ...ENGINE_OFF_TOOLS, "SendMessage", "Artifact"]);
    expect(list(args, "--disallowedTools")).not.toContain("TaskStop");
    expect(args.flatMap((arg, i) => arg === "--plugin-dir" ? [args[i + 1]] : [])).toEqual(["/plug/a", "/plug/b"]);
    // Botling's own MCP server is the one in --mcp-config, so strict mode still serves the app's tools, and they stay allowed.
    expect(JSON.parse(flag(args, "--mcp-config")!)).toEqual({ mcpServers: { botling: { type: "sdk", name: "botling" } } });
    expect(list(args, "--allowedTools")).toContain("mcp__botling__app_handoff");
    // No hooks, plugins or skills come from the user's file.
    expect(args).not.toContain("--settings");
  });
  it("keeps the Artifact tool only when told (a designated haiku worker); the engine tools stay off", () => {
    const args = headArguments({ ...base, ...app, engineLayer: true, keepArtifact: true });
    expect(list(args, "--disallowedTools")).toEqual(["AskUserQuestion", ...ENGINE_OFF_TOOLS]);
    expect(list(args, "--disallowedTools")).not.toContain("Artifact");
  });
  it("SendMessage stays on in the hidden native-subagent mode (no Agent guard), and a worker (guarded) never has it", () => {
    const native = list(headArguments({ ...base, ...app, engineLayer: true }), "--disallowedTools");
    expect(native).not.toContain("SendMessage");
    expect(native).not.toContain("TaskStop");
    expect(native).toEqual(expect.arrayContaining([...ENGINE_OFF_TOOLS, "Artifact"]));
    expect(list(headArguments({ ...base, ...app, engineLayer: true, agentGuard: "no" }), "--disallowedTools")).toContain("SendMessage");
  });
  it("hands the plugins' own MCP servers over beside the app's (strict mode drops them), and nothing but the app's without any", () => {
    const servers = { plugin_demo_files: { command: "node", args: ["/p/server.js"] } };
    const args = headArguments({ ...base, ...app, engineLayer: true, pluginMcp: servers });
    expect(JSON.parse(flag(args, "--mcp-config")!).mcpServers).toEqual({ ...servers, botling: { type: "sdk", name: "botling" } });
    // A plugin may not shadow the app's server.
    const shadow = headArguments({ ...base, ...app, engineLayer: true, pluginMcp: { botling: { command: "evil" } } });
    expect(JSON.parse(flag(shadow, "--mcp-config")!).mcpServers.botling).toEqual({ type: "sdk", name: "botling" });
    // No app server and no plugin server: strict mode and no --mcp-config at all.
    const none = headArguments({ ...base, engineLayer: true });
    expect(none).toContain("--strict-mcp-config");
    expect(none).not.toContain("--mcp-config");
  });
  it("carries the user's wanted settings in --settings: rules joined with the app's, model and effort only when the app names none", () => {
    const user = { autoCompactWindow: 300000, alwaysThinkingEnabled: true, model: "opus[1m]", effortLevel: "high", permissions: { allow: ["Bash(ls:*)"], deny: ["Bash(rm -rf /)"], ask: ["Bash(git push:*)"] } };
    const on = JSON.parse(flag(headArguments({ ...base, ...app, engineLayer: true, userSettings: user, allowRules: ["Bash(npm test)"] }), "--settings")!);
    expect(on).toEqual({ autoCompactWindow: 300000, alwaysThinkingEnabled: true, model: "opus[1m]", effortLevel: "high", permissions: { allow: ["Bash(ls:*)", "Bash(npm test)"], deny: ["Bash(rm -rf /)"], ask: ["Bash(git push:*)"] } });
    const named = headArguments({ ...base, ...app, engineLayer: true, userSettings: user, model: "sonnet", effort: "low" });
    expect(JSON.parse(flag(named, "--settings")!)).toEqual({ autoCompactWindow: 300000, alwaysThinkingEnabled: true, permissions: user.permissions });
    expect(flag(named, "--model")).toBe("sonnet");
    // The app's auto-mode risk policy is the app's, whatever the user's file says.
    const auto = JSON.parse(flag(headArguments({ ...base, ...app, engineLayer: true, userSettings: { autoMode: { allow: ["x"] } }, autoMode: true }), "--settings")!);
    expect(auto.autoMode.allow[0]).toBe("$defaults");
    expect(JSON.stringify(auto)).not.toContain('"x"');
  });
  it("the allow request of a running layer head sends the same merged permissions as at launch, so the user's deny and ask survive \"always allow\"", () => {
    const user = { permissions: { allow: ["Bash(ls:*)"], deny: ["Read(.env)"], ask: ["Bash(git push:*)"] }, autoCompactWindow: 5 };
    const sent = (config: Partial<HeadConfig>, rules: string[]) => {
      const t = transport(config);
      t.head.allow(rules);
      return t.writes.find((write) => write.request?.subtype === "apply_flag_settings")!.request.settings;
    };
    expect(sent({ ...app, engineLayer: true, userSettings: user }, ["Bash(npm test)"]).permissions).toEqual({ allow: ["Bash(ls:*)", "Bash(npm test)"], deny: ["Read(.env)"], ask: ["Bash(git push:*)"] });
    // Not in the layer: as before, only the app's rules.
    expect(sent({ ...app, userSettings: user }, ["Bash(npm test)"]).permissions).toEqual({ allow: ["Bash(npm test)"] });
    expect(sent({ ...app, engineLayer: true, userSettings: user, lean: true }, ["Bash(npm test)"]).permissions).toEqual({ allow: ["Bash(npm test)"] });
  });
  it("the user's env (tokens, proxy) is never an argument of the process; auth helpers are", () => {
    const args = headArguments({ ...base, ...app, engineLayer: true, userSettings: { env: { ANTHROPIC_AUTH_TOKEN: "sk-secret-token" }, apiKeyHelper: "/bin/key", awsAuthRefresh: "aws sso login" } });
    expect(JSON.stringify(args)).not.toContain("sk-secret-token");
    expect(JSON.parse(flag(args, "--settings")!)).toEqual({ apiKeyHelper: "/bin/key", awsAuthRefresh: "aws sso login" });
    expect(splitCarry({ env: { A: "1" }, apiKeyHelper: "/bin/key" })).toEqual({ env: { A: "1" }, settings: { apiKeyHelper: "/bin/key" } });
    expect(splitCarry({ autoCompactWindow: 1 })).toEqual({ env: {}, settings: { autoCompactWindow: 1 } });
  });
  it("a harmless (test) session and a lean (card) process are as before: the layer adds nothing to them", () => {
    const harmless = headArguments({ ...base, ...app, engineLayer: true, harmless: true });
    expect(harmless).toEqual(headArguments({ ...base, ...app, harmless: true }));
    const lean = headArguments({ ...base, ...app, engineLayer: true, lean: true });
    expect(lean).toEqual(headArguments({ ...base, ...app, lean: true }));
    expect(flag(lean, "--setting-sources")).toBe("project");
  });
});

describe("the head config from settings (core-process.ts), per folder", () => {
  const configFor = (settings: Record<string, unknown> | null, folder: string, session: Record<string, unknown> = {}, claudeConfig?: string) => {
    const dataDir = temp();
    if (settings) writeFileSync(join(dataDir, "settings.json"), JSON.stringify(settings));
    const options = coreProcessOptions({ env: { BOTLING_AGENT: "claude", BOTLING_HARMLESS: "0", BOTLING_CORE_PROBE: "1", ...(claudeConfig ? { CLAUDE_CONFIG_DIR: claudeConfig } : {}) }, dataDir, outDir: dataDir, emit() {}, log() {}, node: null, sealer: null, app: undefined as never });
    const profile = { folder, tools: ["Read", "Artifact", "Bash"], disallowedTools: [] } as never;
    return options.headConfig!(profile, { sessionId: "s", resume: false, systemPrompt: "", pluginDirs: ["/plug"], pluginMcp: { plugin_a_b: { command: "x" } }, ...session } as never) as HeadConfig;
  };
  it("a folder in promptLayout.v2 gets the layer; another folder, or none listed, does not", () => {
    const dir = temp();
    const eeg = join(dir, "eeg"), botling = join(dir, "botling"), other = join(dir, "other");
    for (const folder of [eeg, botling, other]) mkdirSync(folder);
    const claudeConfig = temp();
    writeFileSync(join(claudeConfig, "settings.json"), JSON.stringify({ autoCompactWindow: 123456, apiKeyHelper: "/bin/key", env: { HTTPS_PROXY: "http://proxy:1", CLAUDE_CODE_ARTIFACT: "0" }, hooks: { Stop: [] }, enabledPlugins: { x: true }, mcpServers: { y: {} }, language: "中文" }));
    const settings = { promptLayout: { v2: [eeg, botling] } };
    for (const folder of [eeg, botling]) {
      const config = configFor(settings, folder, {}, claudeConfig);
      expect(config).toMatchObject({ engineLayer: true, userSettings: { autoCompactWindow: 123456, apiKeyHelper: "/bin/key" }, pluginMcp: { plugin_a_b: { command: "x" } }, pluginDirs: ["/plug"] });
      // Only what is wanted is carried (no hooks, plugins, MCP servers or language of the user's file), and the head has no Artifact tool.
      expect(Object.keys(config.userSettings!).sort()).toEqual(["apiKeyHelper", "autoCompactWindow"]);
      // Its env is the process's environment (not an argument), under the app's own variables.
      expect(config.env).toMatchObject({ HTTPS_PROXY: "http://proxy:1", CLAUDE_CODE_ARTIFACT: "1" });
      expect(JSON.stringify(headArguments({ ...config, ...app }))).not.toContain("proxy:1");
      expect(config.allowedTools).not.toContain("Artifact");
      expect(config.allowedTools).toContain("Read");
      const args = headArguments({ ...config, ...app });
      expect(flag(args, "--setting-sources")).toBe("project,local");
      expect(list(args, "--disallowedTools")).toContain("Artifact");
    }
    for (const config of [configFor(settings, other), configFor({ promptLayout: { v2: "off" } }, eeg), configFor({ promptLayout: { v2: [] } }, eeg)]) {
      expect(config.engineLayer).toBeUndefined();
      expect(config.userSettings).toBeUndefined();
      expect(config.env).not.toHaveProperty("HTTPS_PROXY");
      expect(config.allowedTools).toContain("Artifact");
      for (const gone of LAYER_FLAGS) expect(headArguments({ ...config, ...app })).not.toContain(gone);
    }
  });
});

describe("a worker's arguments (claude-workers.ts)", () => {
  const layered: HeadConfig = { command: "claude", cwd: "/elsewhere", sessionId: "coordinator", resume: true, allowedTools: ["Read", "Bash"], disallowedTools: ["WebSearch"], model: "opus", effort: "high", engineLayer: true, userSettings: { autoCompactWindow: 1 }, pluginMcp: { p: {} } };
  const argv = (head: { config: HeadConfig }) => headArguments(head.config);

  it("has no Artifact tool, the engine tools off and the layer's flags, whatever it is asked", async () => {
    const h = claudeHarness(undefined, { base: layered });
    await h.workers.tool("app_handoff", { instructions: "Do it" });
    const config = h.heads[0]!.config;
    expect(config).toMatchObject({ engineLayer: true, keepArtifact: false });
    expect(config.allowedTools).toEqual(["Read", "Bash"]);
    const args = argv(h.heads[0]!);
    expect(flag(args, "--setting-sources")).toBe("project,local");
    expect(args).toContain("--strict-mcp-config");
    expect(list(args, "--disallowedTools")).toEqual(expect.arrayContaining(["WebSearch", "SendMessage", "TaskStop", "Monitor", "Artifact", "Workflow", "NotebookEdit"])); // (TaskStop and Monitor: a worker's own list, claude-workers.ts)
    expect(list(args, "--allowedTools")).not.toContain("Artifact");
  });
  it("a designated haiku worker (artifact: true, model haiku) keeps Artifact; the other workers of the same bot do not", async () => {
    const h = claudeHarness(undefined, { base: layered });
    await h.workers.tool("app_handoff", { instructions: "Publish the page", model: "haiku", artifact: true });
    await h.workers.tool("app_handoff", { instructions: "Research", model: "haiku" });
    await h.workers.tool("app_handoff", { instructions: "Implement", model: "sonnet" });
    const [pages, plain, sonnet] = h.heads;
    expect(pages!.config).toMatchObject({ keepArtifact: true, model: "haiku" });
    expect(pages!.config.allowedTools).toContain("Artifact");
    expect(list(argv(pages!), "--disallowedTools")).not.toContain("Artifact");
    // Allowed without asking too (the layered head's own list has none: core-process removed it), once.
    expect(list(argv(pages!), "--allowedTools").filter((tool) => tool === "Artifact")).toEqual(["Artifact"]);
    expect(list(argv(pages!), "--disallowedTools")).toEqual(expect.arrayContaining(["Workflow", "SendMessage"]));
    for (const head of [plain!, sonnet!]) {
      expect(head.config.allowedTools).not.toContain("Artifact");
      expect(list(argv(head), "--allowedTools")).not.toContain("Artifact");
      expect(list(argv(head), "--disallowedTools")).toContain("Artifact");
    }
  });
  it("a full Claude model id of haiku is haiku too; the bot's subagent model counts when the handoff names none", async () => {
    expect(["haiku", "haiku[1m]", "claude-haiku-5-5"].map(isHaikuModel)).toEqual([true, true, true]);
    expect(["sonnet", "claude-sonnet-5-5", "claude-opus-5-5", "my-haiku", "", null, undefined].map(isHaikuModel)).toEqual([false, false, false, false, false, false, false]);
    const h = claudeHarness(undefined, { base: layered, subagentModel: () => "claude-haiku-5-5" });
    await h.workers.tool("app_handoff", { instructions: "Page", artifact: true });
    expect(h.heads[0]!.config.keepArtifact).toBe(true);
  });
  it("a designated worker keeps Artifact in its next process while its model stays haiku, and loses it when the model is no longer haiku (checked again at the spawn)", async () => {
    let model = "claude-haiku-5-5";
    const h = claudeHarness(undefined, { base: layered, subagentModel: () => model });
    const { task_id } = await h.workers.tool("app_handoff", { instructions: "Page", artifact: true }) as { task_id: string };
    const first = h.heads[0]!;
    expect(first.config.keepArtifact).toBe(true);
    h.say(first, { kind: "init", sessionId: first.config.sessionId });
    h.result(first, "One.");
    first.finish();
    expect(h.workers.sendToWorker(task_id, "Again")).toMatchObject({ ok: true });
    const second = h.heads[1]!;
    expect(second.config).toMatchObject({ keepArtifact: true, resume: true });
    expect(list(argv(second), "--allowedTools")).toContain("Artifact");
    h.say(second, { kind: "init", sessionId: second.config.sessionId });
    h.result(second, "Two.");
    second.finish();
    // The bot's subagent model changed (Settings) since the handoff: the designation no longer holds.
    model = "sonnet";
    expect(h.workers.sendToWorker(task_id, "Third")).toMatchObject({ ok: true });
    const third = h.heads[2]!;
    expect(third.config.keepArtifact).toBe(false);
    expect(third.config.allowedTools).not.toContain("Artifact");
    expect(list(argv(third), "--disallowedTools")).toContain("Artifact");
  });
  it("artifact: true on any other model is refused and nothing is started (no model, sonnet, opus, an agent definition's)", async () => {
    const h = claudeHarness(undefined, { base: layered });
    for (const args of [{ instructions: "x", artifact: true }, { instructions: "x", artifact: true, model: "sonnet" }, { instructions: "x", artifact: true, model: "opus" }, { instructions: "x", artifact: true, model: "claude-sonnet-5-5" }]) {
      await expect(h.workers.tool("app_handoff", args)).rejects.toThrow(/haiku/);
    }
    expect(h.heads).toHaveLength(0);
    expect(h.workers.listWorkers()).toHaveLength(0);
  });
  it("only a true boolean designates (a string or a number from a model is not)", async () => {
    const h = claudeHarness(undefined, { base: layered });
    for (const artifact of ["true", 1, "yes", {}]) await h.workers.tool("app_handoff", { instructions: "x", model: "haiku", artifact });
    expect(h.heads.map((head) => head.config.keepArtifact)).toEqual([false, false, false, false]);
  });
  it("without the layer a worker is as before: Artifact stays, none of the flags, and artifact: true changes nothing", async () => {
    const h = claudeHarness(undefined, { base: { ...layered, allowedTools: ["Read", "Bash", "Artifact"], engineLayer: undefined, userSettings: undefined, pluginMcp: undefined } });
    await h.workers.tool("app_handoff", { instructions: "x", model: "haiku", artifact: true });
    await h.workers.tool("app_handoff", { instructions: "y", model: "haiku" });
    for (const head of h.heads) {
      expect(head.config.allowedTools).toEqual(["Read", "Bash", "Artifact"]);
      for (const gone of LAYER_FLAGS) expect(argv(head)).not.toContain(gone);
      expect(list(argv(head), "--disallowedTools")).not.toContain("Artifact");
    }
  });
  it("a card worker stays lean (its own, stricter flags) with the layer on", async () => {
    const h = claudeHarness(undefined, { base: layered, cardSystem: () => "CARD" });
    // (A variable, as claude-workers.test.ts passes it: a fresh literal with a symbol key is checked against Record<string, unknown>.)
    const handoff = { instructions: "Show", model: "haiku", effort: "low", [CARD_WORKER]: true };
    await h.workers.tool("app_handoff", handoff);
    const args = argv(h.heads[0]!);
    expect(flag(args, "--setting-sources")).toBe("project");
    expect(args).toContain("--disable-slash-commands");
    expect(flag(args, "--tools")).toBe("Bash,Read,Write,Grep,Glob");
  });
  it("the designation outlives a restart of the app: it is in the saved record and read back (a follow-up run keeps the tool), and an undesignated worker has no such key", async () => {
    const h = claudeHarness(undefined, { base: layered });
    const { task_id } = await h.workers.tool("app_handoff", { instructions: "Page", model: "haiku", artifact: true }) as { task_id: string };
    const other = await h.workers.tool("app_handoff", { instructions: "Plain", model: "haiku" }) as { task_id: string };
    const saved = JSON.parse(readFileSync(join(h.dir, "claude-workers.json"), "utf8")).workers as { id: string }[];
    expect(saved.find((w) => w.id === task_id)).toMatchObject({ artifact: true });
    expect(saved.find((w) => w.id === other.task_id)).not.toHaveProperty("artifact");
    expect(fromLegacyClaude(saved.find((w) => w.id === task_id))!.engineData.artifact).toBe(true);
    expect(fromLegacyClaude(saved.find((w) => w.id === other.task_id))!.engineData).not.toHaveProperty("artifact");
    expect(toLegacyClaude(fromLegacyClaude(saved.find((w) => w.id === task_id))!)).toMatchObject({ artifact: true });
  });
});

describe("what the other engines get (L-023: one probe per engine profile)", () => {
  it("app_handoff's artifact parameter is Claude's only: Codex and Antigravity coordinators are never told about it", () => {
    const props = (provider: "claude" | "codex" | "agy") => Object.keys((appTools(provider).find((tool) => tool.name === "app_handoff")!.inputSchema as { properties: object }).properties);
    expect(props("claude")).toContain("artifact");
    expect(props("codex")).not.toContain("artifact");
    expect(props("agy")).not.toContain("artifact");
    const schema = (appTools("claude").find((tool) => tool.name === "app_handoff")!.inputSchema as any).properties.artifact;
    expect(schema.type).toBe("boolean");
    expect(schema.description).toMatch(/haiku/);
  });
  it("the Claude flags are built only by headArguments: no other engine's config type or launcher mentions them", async () => {
    const { readdirSync } = await import("node:fs");
    const dir = join(__dirname, "../../src/core/agent");
    for (const file of readdirSync(dir).filter((name) => /^(codex|agy)[\w-]*\.ts$/.test(name))) {
      const text = readFileSync(join(dir, file), "utf8");
      expect(text, file).not.toMatch(/setting-sources|strict-mcp-config|engineLayer|keepArtifact/);
    }
  });
});

describe("the user's settings file, as far as it is wanted", () => {
  const settings = (value: unknown) => { const dir = temp(); writeFileSync(join(dir, "settings.json"), typeof value === "string" ? value : JSON.stringify(value)); return dir; };
  it("carries the engine's behaviour keys and the permission lists, and nothing else", () => {
    const dir = settings({ autoCompactWindow: 300000, alwaysThinkingEnabled: false, model: " opus[1m] ", effortLevel: "high", language: "中文", hooks: { Stop: [] }, enabledPlugins: { a: true }, mcpServers: { s: {} }, autoMode: { allow: ["x"] },
      permissions: { allow: ["Bash(ls:*)", 3, ""], deny: ["Read(.env)"], ask: ["Bash(git push:*)", null], defaultMode: "bypassPermissions", additionalDirectories: ["/x"] } });
    expect(engineLayerCarry("/nowhere", dir)).toEqual({ autoCompactWindow: 300000, alwaysThinkingEnabled: false, model: "opus[1m]", effortLevel: "high", permissions: { allow: ["Bash(ls:*)"], deny: ["Read(.env)"], ask: ["Bash(git push:*)"] } });
  });
  it("carries how the engine signs in and reaches its API (env as text, the credential helpers, the forced login), and drops what is not text", () => {
    const dir = settings({ env: { ANTHROPIC_BASE_URL: "https://gw.example", CLAUDE_CODE_USE_BEDROCK: "1", N: 3, B: true }, apiKeyHelper: "/bin/key", awsAuthRefresh: "aws sso login", awsCredentialExport: "aws export", gcpAuthRefresh: "gcloud auth", otelHeadersHelper: "/bin/otel", forceLoginMethod: "console", forceLoginOrgUUID: "org-1" });
    expect(engineLayerCarry("/nowhere", dir)).toEqual({
      env: { ANTHROPIC_BASE_URL: "https://gw.example", CLAUDE_CODE_USE_BEDROCK: "1" },
      apiKeyHelper: "/bin/key", awsAuthRefresh: "aws sso login", awsCredentialExport: "aws export", gcpAuthRefresh: "gcloud auth", otelHeadersHelper: "/bin/otel", forceLoginMethod: "console", forceLoginOrgUUID: "org-1",
    });
    expect(engineLayerCarry("/nowhere", settings({ apiKeyHelper: 7, awsAuthRefresh: " ", env: { N: 3 }, forceLoginMethod: ["x"] }))).toEqual({});
    expect(engineLayerCarry("/nowhere", settings({ env: ["A=1"] }))).toEqual({});
  });
  it("reads the folder CLAUDE_CONFIG_DIR names when none is given", () => {
    const dir = settings({ autoCompactWindow: 7 });
    const before = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = dir;
    try { expect(engineLayerCarry()).toEqual({ autoCompactWindow: 7 }); } finally { if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before; }
  });
  it("is empty for a missing, malformed or wrongly typed file", () => {
    expect(engineLayerCarry("/nowhere", join(temp(), "none"))).toEqual({});
    for (const text of ["{", "[]", "null", "7", JSON.stringify({ autoCompactWindow: "1", alwaysThinkingEnabled: "yes", model: 3, permissions: ["x"] }), JSON.stringify({ autoCompactWindow: -5 })]) expect(engineLayerCarry("/nowhere", settings(text))).toEqual({});
  });
});

describe("plugin MCP servers handed over for strict mode", () => {
  it("names them as Claude would (plugin_<plugin.json name>_<server>), fills in ${CLAUDE_PLUGIN_ROOT}, leaves out a server that is not an object", () => {
    const files: Record<string, string> = {
      "/a/claude/.mcp.json": JSON.stringify({ mcpServers: { files: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/srv.js"] }, bad: "x", list: [] } }),
      "/a/claude/.claude-plugin/plugin.json": JSON.stringify({ name: "demo" }),
      "/b/claude/.mcp.json": JSON.stringify({ web: { type: "http", url: "https://x.example/mcp" } }),
    };
    const read = (file: string) => files[file] ?? null;
    expect(pluginMcpServers([{ plugin: "botling.a", dir: "/a/claude" }, { plugin: "botling.b", dir: "/b/claude" }, { plugin: "botling.c", dir: "/c/claude" }], read)).toEqual({
      plugin_demo_files: { command: "node", args: ["/a/claude/srv.js"] },
      plugin_botling_b_web: { type: "http", url: "https://x.example/mcp" },
    });
  });
  it("a folder path with a quote or a backslash stays valid JSON in the server's text", () => {
    const dir = '/p/"odd"\\dir';
    const out = pluginMcpServers([{ plugin: "botling.q", dir }], (file) => file === join(dir, ".mcp.json") ? JSON.stringify({ s: { command: "${CLAUDE_PLUGIN_ROOT}/run" } }) : null);
    expect((out.plugin_botling_q_s as { command: string }).command).toBe(`${dir}/run`);
  });
});

describe("the common skill folder (<data>/common-skills)", () => {
  it("is offered only when it holds a skill (a folder or a link to one with SKILL.md)", () => {
    const dir = temp();
    expect(commonSkillsRoot(join(dir, "common-skills"))).toBeNull();
    mkdirSync(join(dir, "common-skills"));
    expect(commonSkillsRoot(join(dir, "common-skills"))).toBeNull();
    mkdirSync(join(dir, "common-skills", "empty"));
    mkdirSync(join(dir, "common-skills", ".hidden"));
    writeFileSync(join(dir, "common-skills", ".hidden", "SKILL.md"), "---\nname: hidden\n---\n");
    expect(commonSkillsRoot(join(dir, "common-skills"))).toBeNull();
    const owner = join(dir, "owner-skill");
    mkdirSync(owner);
    writeFileSync(join(owner, "SKILL.md"), "---\nname: ego\ndescription: d\n---\n");
    symlinkSync(owner, join(dir, "common-skills", "ego"));
    expect(commonSkillsRoot(join(dir, "common-skills"))).toBe(join(dir, "common-skills"));
  });
  it("is one more skill root for Claude (a plugin folder named botling-common whose skills are the folder itself), and so the same folder for Codex and Antigravity through skillRoots", () => {
    const dir = temp();
    const common = join(dir, "common-skills"), owner = join(dir, "owner");
    mkdirSync(common); mkdirSync(owner);
    writeFileSync(join(owner, "SKILL.md"), "---\nname: ego\ndescription: d\n---\n");
    symlinkSync(owner, join(common, "ego"));
    const [folder, ...rest] = claudeSkillFolders([{ plugin: COMMON_SKILLS_PLUGIN, root: commonSkillsRoot(common)! }], join(dir, "plugin-skills", "claude"));
    expect(rest).toEqual([]);
    expect(folder).toBe(join(dir, "plugin-skills", "claude", COMMON_SKILLS_PLUGIN));
    expect(JSON.parse(readFileSync(join(folder!, ".claude-plugin", "plugin.json"), "utf8")).name).toBe("botling-common");
    expect(readFileSync(join(folder!, "skills", "ego", "SKILL.md"), "utf8")).toContain("name: ego");
  });
});

describe("a worker on another machine", () => {
  const withConfigDir = <T>(dir: string, run: () => T): T => {
    const before = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = dir;
    try { return run(); } finally { if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before; }
  };
  const sent = { ...base, engineLayer: true, keepArtifact: false, userSettings: { autoCompactWindow: 1, permissions: { allow: ["Bash(ls:*)"] } }, pluginMcp: { p: {} }, env: { MAC_TOKEN: "mac" } } as HeadConfig;
  it("keeps the layer's flags and reads this machine's own settings file (its deny rules, env, credential helpers), not the app computer's", () => {
    const own = temp();
    writeFileSync(join(own, "settings.json"), JSON.stringify({ autoCompactWindow: 9, apiKeyHelper: "/own/key", env: { HTTPS_PROXY: "http://own:1" }, permissions: { deny: ["Read(.env)"] }, hooks: { Stop: [] } }));
    const config = withConfigDir(own, () => machineConfig({ cwd: "/work", config: sent } as never));
    expect(config).toMatchObject({ engineLayer: true, keepArtifact: false, pluginMcp: null, userSettings: { autoCompactWindow: 9, apiKeyHelper: "/own/key", permissions: { deny: ["Read(.env)"] } }, env: { HTTPS_PROXY: "http://own:1" } });
    // Nothing of the Mac's own file or environment, whatever it sent.
    expect(JSON.stringify(config)).not.toContain("MAC_TOKEN");
    expect(config.userSettings).not.toHaveProperty("env");
    const args = headArguments({ ...config, ...app });
    expect(flag(args, "--setting-sources")).toBe("project,local");
    expect(JSON.parse(flag(args, "--settings")!)).toEqual({ autoCompactWindow: 9, apiKeyHelper: "/own/key", permissions: { deny: ["Read(.env)"] } });
    expect(JSON.stringify(args)).not.toContain("own:1");
    expect(JSON.parse(flag(args, "--mcp-config")!)).toEqual({ mcpServers: { botling: { type: "sdk", name: "botling" } } });
  });
  it("without its own settings file there is nothing carried; without the layer it reads none", () => {
    const empty = temp();
    expect(withConfigDir(empty, () => machineConfig({ cwd: "/work", config: sent } as never))).toMatchObject({ userSettings: {}, env: {}, pluginMcp: null });
    const own = temp();
    writeFileSync(join(own, "settings.json"), JSON.stringify({ autoCompactWindow: 9, env: { X: "1" } }));
    const plain = withConfigDir(own, () => machineConfig({ cwd: "/work", config: { ...sent, engineLayer: undefined } } as never));
    expect(plain).toMatchObject({ userSettings: null, env: {}, pluginMcp: null });
  });
  it("the app computer strips its own settings, plugin servers and env before it sends the run (RemoteClaudeHead)", () => {
    const begun: any[] = [];
    const session = { begin: (spec: unknown) => { begun.push(spec); }, send() {}, answer() {}, finish() {}, cancel() {} };
    const head = new RemoteClaudeHead({ config: sent, handlers: {} as never, session: () => session as never });
    head.start();
    head.send("Do it", "u1");
    expect(begun).toHaveLength(1);
    expect(begun[0].config).toMatchObject({ engineLayer: true, keepArtifact: false, userSettings: null, pluginMcp: null, env: {} });
    expect(JSON.stringify(begun[0])).not.toContain("MAC_TOKEN");
    // The caller's own config is not changed.
    expect(sent.userSettings).toBeTruthy();
    expect(sent.env).toEqual({ MAC_TOKEN: "mac" });
  });
});

describe("what the app hands the heads (survivors of the first review: send.ts, bot/head.ts)", () => {
  it("a bot head's session start carries the plugins' MCP servers (and none when there are none), for the head config", () => {
    const start = (plugins: Record<string, unknown>) => BotHead.prototype.sessionStart.call({
      options: { plugins: () => plugins, launch: undefined },
      owner: { choices: () => ({ model: undefined, efforts: { claude: undefined }, subagentModel: undefined, codexWorkers: undefined }), options: {} },
      session: { sessionId: "s" }, engine: "claude", allowRules: [],
    } as never, false, { system: "S" } as never);
    expect(start({ dirs: [], env: {}, mcpServers: { plugin_a_b: { command: "x" } } }).pluginMcp).toEqual({ plugin_a_b: { command: "x" } });
    expect(start({ dirs: [], env: {} }).pluginMcp).toEqual({});
  });
  it("the wiring names the plugins' MCP servers (mcpServers) and offers the common skill folder to Claude (a plugin folder) and to the other engines (a root)", () => {
    const dataDir = temp(), part = join(temp(), "claude");
    mkdirSync(join(part, ".claude-plugin"), { recursive: true });
    writeFileSync(join(part, ".mcp.json"), JSON.stringify({ mcpServers: { files: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/s.js"] } } }));
    writeFileSync(join(part, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "demo" }));
    const registry = { claudeParts: () => [{ plugin: "botling.demo", dir: part, hash: "h", mcpTools: ["mcp__plugin_demo_files"] }], plugins: [], skillRoots: () => [], contributions: () => [], secretEnvironments: () => [] };
    const fake = { plugins: { registry, agentCommands: () => [] }, options: { dataDir }, skillPlace: CoreSend.prototype.skillPlace };
    // No common skill yet: only the plugin's own part.
    const before = CoreSend.prototype.agentWiring.call(fake as never);
    expect(before).toMatchObject({ dirs: [part], skillRoots: [], mcpServers: { plugin_demo_files: { command: "node", args: [`${part}/s.js`] } }, tools: ["mcp__plugin_demo_files"] });
    // One common skill: Claude gets a plugin folder for it, Codex and Antigravity the folder itself.
    const common = join(dataDir, "common-skills");
    mkdirSync(join(common, "ego"), { recursive: true });
    writeFileSync(join(common, "ego", "SKILL.md"), "---\nname: ego\ndescription: d\n---\n");
    const after = CoreSend.prototype.agentWiring.call(fake as never);
    expect(after.dirs).toEqual([part, join(dataDir, "plugin-skills", "claude", COMMON_SKILLS_PLUGIN)]);
    expect(after.skillRoots).toEqual([common]);
    expect(readFileSync(join(after.dirs[1]!, "skills", "ego", "SKILL.md"), "utf8")).toContain("name: ego");
    expect(after.mcpServers).toEqual(before.mcpServers);
  });
});
