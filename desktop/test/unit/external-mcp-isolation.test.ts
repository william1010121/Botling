// A Claude bot starts without the user's own MCP servers (~/.claude.json, the project's .mcp.json), always: the per-bot opt-in for them
// and the per-bot special skills are gone (user decision 2026-12-29: every engine's bots have the same abilities). What these tests pin:
//  - the launch, head and local worker, is strict and names only the plugins' servers and Botling's own, also with a settings.json that
//    still has the old keys (`botExternalMcp`, `botSkills`); that file loads, and is not rewritten without them (CS-25);
//  - what stays: the user's allow rules, the plugins' MCP servers, the common skills for every engine;
//  - the removed commands are refused, and no engine's text speaks of a setting for MCP servers or of special skills.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAIN_COMMANDS, PROTOCOL_VERSION, RENDERER_COMMANDS, parseInbound } from "../../src/contract";
import { headArguments, type HeadConfig } from "../../src/core/agent/head";
import { BotHead } from "../../src/core/bot/head";
import { coreProcessOptions } from "../../src/core/core-process";
import { botPrompts, desktopPrompts } from "../../src/core/prompts";
import { Core } from "../../src/core/server";
import { CoreSend } from "../../src/core/server/send";
import { MAIN_BOT_ID } from "../../src/core/store/records";
import { Layout } from "../../src/core/store/workspace";
import { COMMAND_SCOPES } from "../../src/protocol/scopes";
import { COMMAND_ROUTES } from "../../src/server/intents/commands";
import { claudeHarness } from "../claude-workers-fake";
import { tempDir } from "../helpers";

const flag = (args: string[], name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const servers = (args: string[]) => JSON.parse(flag(args, "--mcp-config")!).mcpServers as Record<string, unknown>;
const skill = (root: string, name: string) => { mkdirSync(join(root, name), { recursive: true }); writeFileSync(join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: d\n---\n`); };

const saved = { home: process.env.HOME, claude: process.env.CLAUDE_CONFIG_DIR };
afterEach(() => {
  if (saved.home === undefined) delete process.env.HOME; else process.env.HOME = saved.home;
  if (saved.claude === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved.claude;
});

/** A user with MCP servers and a skill of their own, a project with an .mcp.json, and a settings.json an older version wrote. */
function world() {
  const dir = tempDir("mcp-isolation");
  const home = join(dir, "home"), claude = join(home, ".claude"), data = join(dir, "data"), project = join(dir, "project");
  for (const folder of [claude, data, project]) mkdirSync(folder, { recursive: true });
  const mine = JSON.stringify({ mcpServers: { "user-docs": { command: "npx", args: ["user-docs"] } } });
  writeFileSync(join(home, ".claude.json"), mine);
  writeFileSync(join(claude, ".claude.json"), mine);
  writeFileSync(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { "project-db": { command: "npx", args: ["project-db"] } } }));
  writeFileSync(join(claude, "settings.json"), JSON.stringify({ permissions: { allow: ["Bash(make:*)"], deny: ["Bash(rm:*)"] } }));
  skill(join(claude, "skills"), "colab-ops");
  const given = ["user-docs", "project-db"].map((name, i) => ({ name, source: i ? "project" : "claude-user", configHash: "a".repeat(64) }));
  const old = {
    botExternalMcp: { [MAIN_BOT_ID]: given, BOT: given, [project]: given },
    botSkills: { [MAIN_BOT_ID]: ["colab-ops"], BOT: ["colab-ops"], [project]: ["colab-ops"] },
  };
  writeFileSync(Layout.settings(data), JSON.stringify(old));
  process.env.HOME = home; process.env.CLAUDE_CONFIG_DIR = claude;
  return { dir, home, data, project, old };
}

describe("a Claude launch, with the user's own MCP servers on disk and the old per-bot keys in settings.json", () => {
  let w: ReturnType<typeof world>;
  let config: HeadConfig;
  beforeEach(() => {
    w = world();
    // One enabled plugin whose Claude part brings an MCP server.
    const part = join(w.dir, "plugin", "claude");
    mkdirSync(join(part, ".claude-plugin"), { recursive: true });
    writeFileSync(join(part, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "demo" }));
    writeFileSync(join(part, ".mcp.json"), JSON.stringify({ mcpServers: { files: { command: "node", args: ["s.js"] } } }));
    const registry = { claudeParts: () => [{ plugin: "acme.demo", dir: part, hash: "1", mcpTools: [] }], plugins: [], skillRoots: () => [], contributions: () => [], secretEnvironments: () => [] };
    const wiring = CoreSend.prototype.agentWiring.call({
      host: { plugins: { registry, agentCommands: () => [] }, options: { dataDir: w.data } }, skillPlace: CoreSend.prototype.skillPlace, settingsFile: () => w.old,
    } as never, { id: "BOT" });
    const start = BotHead.prototype.sessionStart.call({
      options: { plugins: () => wiring }, owner: { choices: () => ({ efforts: {} }), options: {} }, session: { sessionId: "s" }, engine: "claude", allowRules: ["Bash(npm test)"],
    } as never, false, { system: "S" } as never);
    const options = coreProcessOptions({ env: { BOTLING_AGENT: "claude", BOTLING_HARMLESS: "0", BOTLING_CORE_PROBE: "1" }, dataDir: w.data, outDir: w.data, emit() {}, log() {}, node: null, sealer: null, app: undefined as never });
    config = options.headConfig!({ id: "BOT", folder: w.project, tools: ["Read", "Bash"], disallowedTools: [] } as never, start);
  });

  const expectIsolated = (args: string[], who: string) => {
    expect(args, who).toContain("--strict-mcp-config");
    expect(flag(args, "--setting-sources"), who).toBe("project,local");
    expect(args.filter((arg) => arg === "--mcp-config"), who).toHaveLength(1);
    expect(servers(args), who).toEqual({ plugin_demo_files: { command: "node", args: ["s.js"] }, botling: { type: "sdk", name: "botling" } });
    expect(args.join("\n"), who).not.toMatch(/user-docs|project-db|colab-ops|plugin-skills\/special/);
  };

  it("a head is strict and gets the plugin's server and Botling's own, nothing of the user's", () => {
    expectIsolated(headArguments({ ...config, appMcp: { server: "botling", tools: [] } }), "head");
  });

  it("a local worker of that bot gets the same servers", async () => {
    const h = claudeHarness(undefined, { base: config });
    await h.workers.tool("app_handoff", { instructions: "Check" });
    expectIsolated(headArguments(h.heads[0]!.config), "worker");
  });

  it("stays strict with no plugin server and no app server: no server at all, not the user's", () => {
    const args = headArguments({ ...config, pluginMcp: {}, appMcp: null });
    expect(args).toContain("--strict-mcp-config");
    expect(args).not.toContain("--mcp-config");
  });

  it("still carries the user's own permission rules with the bot's allow rules", () => {
    const { permissions } = JSON.parse(flag(headArguments(config), "--settings")!);
    expect(permissions).toEqual({ allow: ["Bash(make:*)", "Bash(npm test)"], deny: ["Bash(rm:*)"] });
  });
});

describe("a settings.json with the old per-bot keys, in the real Core (CS-25)", () => {
  it("loads, gives no bot anything for them, keeps the common skills for every engine, and keeps the keys on the next write", async () => {
    const w = world();
    skill(join(w.data, "common-skills"), "ego-browser");
    const errors: string[] = [];
    const core = new Core({ dataDir: w.data, headConfig() { throw new Error("No agent allowed"); }, emit() {}, log: (line) => { errors.push(line); }, deferStartup: true, routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
    try {
      core.activated = true;
      const main = core.bots.get(MAIN_BOT_ID)!;
      expect(main.options.pluginStamp!().filter((line) => /^(special|external-mcp):|colab-ops|user-docs|project-db/.test(line))).toEqual([]);
      const wiring = main.options.plugins!();
      expect(wiring).not.toHaveProperty("externalMcp");
      expect(wiring.mcpServers).toEqual({});
      expect(existsSync(join(w.data, "plugin-skills", "special"))).toBe(false);
      // The common set: a plugin folder for Claude, a skill root for Codex and Antigravity.
      expect(wiring.dirs.some((dir) => existsSync(join(dir, "skills", "ego-browser", "SKILL.md")))).toBe(true);
      expect(wiring.skillRoots).toContain(join(w.data, "common-skills"));
      for (const engine of ["claude", "codex", "agy"] as const) expect(main.options.prompts(engine, null).system, engine).not.toMatch(/special skills|colab-ops|user-docs/i);

      await core.handle({ type: "settings.set", change: { key: "appTheme", value: "light" } } as never, new AbortController().signal);
      expect(JSON.parse(readFileSync(Layout.settings(w.data), "utf8"))).toMatchObject({ ...w.old, appTheme: "light" });
      expect(errors.filter((line) => /botSkills|botExternalMcp|settings\.json/.test(line))).toEqual([]);
    } finally { await core.shutdown(); }
  });
});

describe("the removed commands", () => {
  it.each([
    { type: "skills.setBot", botId: "main", skill: "colab-ops", on: true },
    { type: "externalMcp.view", botId: "main" },
    { type: "externalMcp.setBot", botId: "main", name: "docs", source: "claude-user", on: true },
  ])("$type is refused at the wire and is in no table", (cmd) => {
    expect(parseInbound({ v: PROTOCOL_VERSION, id: "x", cmd }).ok).toBe(false);
    expect(parseInbound({ v: PROTOCOL_VERSION, id: "x", cmd: { type: "skills.view" } }).ok).toBe(true);
    for (const table of [RENDERER_COMMANDS, MAIN_COMMANDS] as ReadonlySet<string>[]) expect(table.has(cmd.type)).toBe(false);
    for (const table of [COMMAND_SCOPES, COMMAND_ROUTES]) expect(Object.hasOwn(table, cmd.type)).toBe(false);
  });
});

describe("what each engine's text says of external MCP servers", () => {
  const profile = { id: "b1", name: "Ext", role: "manager" as const, folder: "/p/ext", memoryPath: ".bot/memory.md", job: null, instructions: null };
  it.each(["claude", "codex", "agy"] as const)("%s: isolated, never `claude mcp add`, a plugin instead, and no setting that turns them on", (engine) => {
    const text = desktopPrompts(botPrompts({ profile, engine, language: "en" }), profile, engine, true).system;
    const sentence = /External MCPs[^.]*(?:\.(?!\s|$)[^.]*)*\./.exec(text)?.[0] ?? "";
    expect(sentence).toMatch(/isolated/);
    expect(sentence).toContain("never advise `claude mcp add`");
    expect(sentence).toMatch(/plugin/);
    expect(sentence).not.toMatch(/settings|panel|enable|by default/i);
    expect(text).not.toMatch(/settings panel|special skills/i);
  });
});
