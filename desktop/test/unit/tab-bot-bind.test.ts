import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Host } from "../../../Web/host/src/host";
import { Command } from "../../src/contract";
import { Core } from "../../src/core/server";
import { saveProjectRow } from "../../src/core/projects";
import type { HostCommand } from "../../src/core/plugins/host-client";
import { TabBotDeclaration } from "../../src/core/plugins/tab-declarations";
import { tempDir } from "../helpers";
import type { Engine } from "../../src/core/heads";

const OWNER = "7A7A0000-0000-4000-8000-000000000001";
const OTHER = "7A7A0000-0000-4000-8000-000000000002";
const PLUGIN = "progress-tab";
const source = { kind: "view", plugin: PLUGIN, view: "progress-tab.tab" } as const;
const personalSource = { ...source, view: "progress-tab.personal" };

async function openFixture() {
  const dir = tempDir("tab-bind");
  const folder = tempDir("tab-bind-project");
  const packageDir = join(dir, "plugins", PLUGIN);
  mkdirSync(packageDir, { recursive: true });
  const manifest = {
    name: PLUGIN, version: "0.3.0", engines: { ccb: "^2.10.0" },
    ccb: {
      permissions: ["tools"], host: "host.mjs", web: "web.js",
      contributes: {
        views: [
          { id: source.view, title: "Progress", where: "mainTab", forRole: "marked", chat: "float",
            bot: { default: "own", engine: "any", instructions: "instructions.md" } },
          { id: personalSource.view, title: "Personal", where: "mainTab", forRole: "marked", chat: "float" },
        ],
        tools: [["progress_overview", source.view], ["personal_overview", personalSource.view]].map(([name, view]) => ({
          name, effect: "read", description: "Read progress", views: [view], workers: true,
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
        })),
      },
    },
  };
  writeFileSync(join(packageDir, "package.json"), JSON.stringify(manifest));
  writeFileSync(join(packageDir, "host.mjs"), "export const activate = () => {}");
  writeFileSync(join(packageDir, "web.js"), "export const activate = () => {}");
  writeFileSync(join(packageDir, "instructions.md"), "Read the progress site.");
  saveProjectRow(dir, { id: OWNER, name: "EEG", folder, avatar: "triangle" });
  saveProjectRow(dir, { id: OTHER, name: "Other", folder, avatar: "circle" });
  const handled = vi.fn();
  const allowed = vi.fn(() => true);
  const programs: Host[] = [];
  const sent: unknown[] = [];
  const node: HostCommand = {
    command: "",
    launch: (_script, _cwd, _env, handlers) => {
      const program = new Host(message => {
        sent.push(message);
        handlers.data(JSON.stringify(message) + "\n");
      }, async () => api => {
        for (const name of ["progress_overview", "personal_overview"]) {
          api.tools.handle(name, (args, ctx) => {
            handled(args, ctx);
            return { tabId: ctx.tabId, owner: ctx.owner };
          });
        }
      });
      programs.push(program);
      queueMicrotask(() => handlers.data('{"method":"ready","params":{}}\n'));
      return {
        pid: 0,
        write: text => { void program.receive(JSON.parse(text)); },
        terminate: async () => {},
      };
    },
  };
  const open = () => new Core({
    dataDir: dir, headConfig() { throw new Error("No provider needed."); }, codexConfig() { throw new Error("No provider needed."); }, emit() {}, deferStartup: true,
    mayRunServerPart: allowed, plugins: { node, hostScript: "host.mjs", sealer: null }, approvalTimeoutMs: 50, quitTidyMs: 0,
    routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0,
  });
  const core = open();
  core.plugins.markedTabs.set(PLUGIN, source.view, OWNER, true);
  core.activate();
  await vi.waitFor(() => expect(core.plugins.hostFor(PLUGIN).runs(PLUGIN)).toBe(true));
  return { core, dir, packageDir, handled, open, allowed, programs, sent };
}

const signal = new AbortController().signal;
const bind = (mode: "own" | "owner", owner = OWNER) => ({
  type: "tabs.bind" as const, owner, source, mode, requestId: randomUUID(),
});

describe("dedicated tab bot core and host binding", () => {
  it("opens a declared tab once, reaches only its registered handler, and keeps its old conversation after unbinding", async () => {
    const { core, open, handled } = await openFixture();
    let reopened: Core | undefined;
    try {
      expect(core.bots.get(OWNER)?.profile.tab).toBeUndefined();
      await core.handle({ type: "chat.shown", botId: OWNER, view: "tab", tab: `${PLUGIN}/${source.view}` }, signal);
      const row = core.corePluginWorld.tabs.list(OWNER)[0]!;
      expect(row.bot.mode).toBe("own");
      if (row.bot.mode !== "own") throw new Error("Expected dedicated tab bot");
      const childId = row.bot.botId;
      const child = core.bots.get(childId)!;
      expect(child.view().tab).toMatchObject({ owner: OWNER, tabId: row.id, source });
      expect(readFileSync(child.profile.instructionsFile!, "utf8")).toContain("Read the progress site.");
      expect(core.corePluginWorld.tabs.tools.forBot(OWNER)).toEqual([]);
      expect(core.corePluginWorld.tabs.tools.forBot(OTHER)).toEqual([]);
      expect(core.corePluginWorld.tabs.tools.forBot(childId).map(tool => tool.name)).toEqual(["tab_progress_overview"]);
      expect(core.corePluginWorld.tabs.pluginBot(PLUGIN, row.id)).toBe(childId);
      expect(core.corePluginWorld.tabs.pluginBot("different-plugin", row.id)).toBeNull();
      await expect(child.botTool("tab_progress_overview", {}, "worker")).resolves.toEqual({ tabId: row.id, owner: OWNER });
      expect(handled).toHaveBeenCalledWith({}, { tabId: row.id, botId: childId, owner: OWNER, config: {}, caller: "worker" });
      await expect(child.botTool("tab_undeclared", {}, "worker")).rejects.toThrow("unavailable");
      const repeat = bind("own");
      const first = await core.handle(repeat, signal);
      expect(await core.handle(repeat, signal)).toEqual(first);
      expect(core.corePluginWorld.tabs.list(OWNER)).toEqual([row]);
      await expect(core.handle(bind("own", OTHER), signal)).rejects.toThrow("unavailable");
      expect(Command.safeParse({ ...repeat, source: { ...source, view: null } }).success).toBe(false);

      await core.handle(bind("owner"), signal);
      expect(core.corePluginWorld.tabs.tools.forBot(OWNER).map(tool => tool.name)).toEqual(["tab_progress_overview"]);
      await expect(child.botTool("tab_progress_overview", {}, "worker")).rejects.toThrow("unavailable");
      expect(child.view().tab).toBeUndefined();
      await core.shutdown();
      reopened = open();
      expect(reopened.bots.get(childId)?.profile.parent).toBe(OWNER);
      expect(reopened.bots.get(childId)?.view().tab).toBeUndefined();
      expect(reopened.corePluginWorld.tabs.list(OWNER)[0]?.bot).toEqual({ mode: "owner" });
      reopened.plugins.markedTabs.set(PLUGIN, source.view, OWNER, true);
      const rebound = await reopened.corePluginWorld.tabs.bind(bind("own"));
      expect(rebound.bot).toEqual({ mode: "own", botId: childId });
      await reopened.removeBot(childId, { quiet: true });
      reopened.activate();
      await reopened.handle({ type: "chat.shown", botId: OWNER, view: "tab", tab: `${PLUGIN}/${source.view}` }, signal);
      const replaced = reopened.corePluginWorld.tabs.list(OWNER)[0]!;
      expect(replaced.id).toBe(row.id);
      expect(replaced.bot).toMatchObject({ mode: "own", botId: expect.any(String) });
      expect(replaced.bot).not.toEqual(rebound.bot);
    } finally {
      if (reopened) await reopened.shutdown();
      else await core.shutdown();
    }
  });

  it("restores a dedicated bot's sidebar link, tools and plugin lookup after restarting Core", async () => {
    const { core, open } = await openFixture();
    let reopened: Core | undefined;
    try {
      const row = await core.corePluginWorld.tabs.bind(bind("own"));
      if (row.bot.mode !== "own") throw new Error("Expected dedicated tab bot");
      const { botId } = row.bot;
      await core.shutdown();
      reopened = open();
      const restarted = reopened;
      restarted.activate();
      await vi.waitFor(() => expect(restarted.plugins.hostFor(PLUGIN).runs(PLUGIN)).toBe(true));
      expect(restarted.bots.get(botId)?.view()).toMatchObject({ parent: OWNER, tab: { owner: OWNER, tabId: row.id, source } });
      expect(restarted.corePluginWorld.tabs.tools.forBot(botId).map(tool => tool.name)).toEqual(["tab_progress_overview"]);
      const world = restarted.corePluginWorld.pluginOptions().world;
      expect(world.tabBot?.(PLUGIN, row.id)).toBe(botId);
      expect(world.tabBot?.("different-plugin", row.id)).toBeNull();
    } finally {
      await (reopened ?? core).shutdown();
    }
  });

  it("rejects external links, directories and FIFOs as plugin instructions", async () => {
    const { core, packageDir, dir } = await openFixture();
    try {
      expect(TabBotDeclaration.safeParse({ default: "own", instructions: "../outside.md" }).success).toBe(false);
      writeFileSync(join(dir, "outside.md"), "Private");
      // Replace the name of the declared instructions file with a symlink.
      const path = join(packageDir, "instructions.md");
      unlinkSync(path);
      symlinkSync(join(dir, "outside.md"), path);
      await expect(core.corePluginWorld.tabs.bind(bind("own"))).rejects.toThrow(/unsafe/);
      unlinkSync(path);
      expect(spawnSync("mkfifo", [path]).status).toBe(0);
      await expect(core.corePluginWorld.tabs.bind(bind("own"))).rejects.toThrow(/unsafe/);
      unlinkSync(path);
      mkdirSync(path);
      await expect(core.corePluginWorld.tabs.bind(bind("own"))).rejects.toThrow(/unsafe/);
      expect(core.corePluginWorld.tabs.list(OWNER)).toEqual([]);
    } finally { await core.shutdown(); }
  });

  it("offers a former dedicated bot only the tools of its own bound tab", async () => {
    const { core, handled } = await openFixture();
    try {
      const tabs = core.corePluginWorld.tabs;
      const home = await tabs.bind(bind("own"));
      if (home.bot.mode !== "own") throw new Error("Expected dedicated tab bot");
      const child = core.bots.get(home.bot.botId)!;
      await tabs.bind(bind("owner"));
      expect(child.profile.tab).toMatchObject({ owner: OWNER, tabId: home.id });

      core.plugins.markedTabs.set(PLUGIN, personalSource.view, child.id, true);
      const personal = await tabs.bind({ ...bind("owner", child.id), source: personalSource });
      expect(tabs.tools.forBot(child.id).map(tool => tool.name)).toEqual(["tab_personal_overview"]);
      expect(tabs.tools.forBot(OWNER).map(tool => tool.name)).toEqual(["tab_progress_overview"]);
      expect(tabs.tools.forBot(OTHER)).toEqual([]);
      await expect(child.botTool("tab_progress_overview", {}, "worker")).rejects.toThrow("unavailable");
      expect(handled).not.toHaveBeenCalled();
      await expect(child.botTool("tab_personal_overview", {}, "worker")).resolves.toEqual({ tabId: personal.id, owner: child.id });
      expect(handled).toHaveBeenCalledOnce();
    } finally { await core.shutdown(); }
  });
});


it("records the visible tab even when its dedicated bot cannot be initialized", async () => {
  const { core, packageDir } = await openFixture();
  try {
    unlinkSync(join(packageDir, "instructions.md"));
    const tab = `${PLUGIN}/${source.view}`;
    await expect(core.handle({ type: "chat.shown", botId: OWNER, view: "tab", tab }, signal)).rejects.toThrow("instructions file");
    expect(core.shownChat).toEqual({ botId: OWNER, view: "tab", tab });
  } finally { await core.shutdown(); }
});

it("refuses a dedicated bot for Main, Maintainer and child bots even when the plugin marks the tab there", async () => {
  const { core } = await openFixture();
  try {
    const home = await core.corePluginWorld.tabs.bind(bind("own"));
    if (home.bot.mode !== "own") throw new Error("Expected dedicated tab bot");
    for (const id of [core.mainBotId, core.maintainerId, home.bot.botId]) {
      core.plugins.markedTabs.set(PLUGIN, source.view, id, true);
      await expect(core.corePluginWorld.tabs.bind(bind("own", id))).rejects.toThrow("Only a project or standalone bot");
      expect(core.corePluginWorld.tabs.ensure(id, source)?.bot).toEqual({ mode: "owner" });
    }
  } finally { await core.shutdown(); }
});

it("refuses stale or unauthorized tool calls before the host and rejects stale fingerprints inside it", async () => {
  const { core, allowed, handled, programs, sent } = await openFixture();
  try {
    const plugins = core.plugins;
    const revision = plugins.tabToolPart(PLUGIN)!.revision;
    const host = plugins.hostFor(PLUGIN);
    const request = vi.spyOn(host, "request");
    await expect(plugins.tabToolCall(PLUGIN, "progress_overview", "stale", {}, {})).rejects.toThrow("host changed");
    expect(request).not.toHaveBeenCalled();
    const loaded = vi.spyOn(plugins, "loaded").mockReturnValueOnce(null);
    expect(plugins.tabToolPart(PLUGIN)).toBeUndefined();
    loaded.mockRestore();
    allowed.mockReturnValue(false);
    expect(plugins.tabToolPart(PLUGIN)).toBeUndefined();
    allowed.mockReturnValue(true);
    expect(plugins.tabToolPart(PLUGIN)).toMatchObject({ revision });

    const program = programs.at(-1)!;
    const params = { plugin: PLUGIN, code: "stale", tool: "progress_overview", args: {}, ctx: {} };
    await program.receive({ method: "tools.call", id: 440, params });
    expect(sent).toContainEqual({ id: 440, error: { message: "Tab tool handler unavailable." } });
    expect(handled).not.toHaveBeenCalled();
    await program.receive({ method: "tools.call", id: 441, params: { ...params, code: revision } });
    expect(handled).toHaveBeenCalledOnce();
  } finally { await core.shutdown(); }
});

describe("a dedicated tab bot's engine when none is named: the main head the user chose", () => {
  /** The tab's owner as if created on codex, with heads codex and claude and main head `answerWith` (null: none chosen); the tab bot's engine. */
  async function tabBotEngine(answerWith: Engine | null, engine?: Engine): Promise<Engine | undefined> {
    const { core } = await openFixture();
    try {
      const owner = core.bots.get(OWNER)!;
      Object.defineProperty(owner, "engine", { value: "codex" });
      vi.spyOn(owner, "headsSettings", "get").mockReturnValue({ ...owner.headsSettings, engines: ["codex", "claude"], answerWith });
      const row = await core.corePluginWorld.tabs.bind({ ...bind("own"), ...(engine ? { engine } : {}) });
      return row.bot.mode === "own" ? core.bots.get(row.bot.botId)?.engine : undefined;
    } finally { vi.restoreAllMocks(); await core.shutdown(); }
  }

  it("created on codex, main head claude: the tab bot runs on claude", async () => {
    expect(await tabBotEngine("claude")).toBe("claude");
  });

  it("an engine named in the bind still wins over the main head", async () => {
    expect(await tabBotEngine("claude", "codex")).toBe("codex");
  });

  it("no main head chosen: as before, the first engine (codex)", async () => {
    expect(await tabBotEngine(null)).toBe("codex");
  });
});
