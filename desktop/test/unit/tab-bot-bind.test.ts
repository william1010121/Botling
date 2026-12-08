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
import { tempDir } from "../helpers";

const OWNER = "7A7A0000-0000-4000-8000-000000000001";
const OTHER = "7A7A0000-0000-4000-8000-000000000002";
const PLUGIN = "progress-tab";
const source = { kind: "view", plugin: PLUGIN, view: "progress-tab.tab" } as const;

async function openFixture() {
  const dir = tempDir("tab-bind");
  const folder = tempDir("tab-bind-project");
  const packageDir = join(dir, "plugins", PLUGIN);
  mkdirSync(packageDir, { recursive: true });
  const manifest = {
    name: PLUGIN, version: "0.3.0", engines: { ccb: "^2.8.0" },
    ccb: {
      permissions: ["tools"], host: "host.mjs", web: "web.js",
      contributes: {
        views: [{ id: source.view, title: "Progress", where: "mainTab", forRole: "marked", chat: "float",
          bot: { default: "own", engine: "any", instructions: "instructions.md" } }],
        tools: [{ name: "progress_overview", effect: "read", description: "Read progress", views: [source.view], workers: true,
          inputSchema: { type: "object", properties: {}, additionalProperties: false } }],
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
  const node: HostCommand = {
    command: "",
    launch: (_script, _cwd, _env, handlers) => {
      const program = new Host(message => handlers.data(JSON.stringify(message) + "\n"), async () => api => {
        api.tools.handle("progress_overview", (args, ctx) => {
          handled(args, ctx);
          return { tabId: ctx.tabId, owner: ctx.owner };
        });
      });
      queueMicrotask(() => handlers.data('{"method":"ready","params":{}}\n'));
      return {
        pid: 0,
        write: text => { void program.receive(JSON.parse(text)); },
        terminate: async () => {},
      };
    },
  };
  const open = () => new Core({
    dataDir: dir, headConfig() { throw new Error("No provider needed."); }, emit() {}, deferStartup: true,
    plugins: { node, hostScript: "host.mjs", sealer: null }, approvalTimeoutMs: 50, quitTidyMs: 0,
    routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0,
  });
  const core = open();
  core.plugins.markedTabs.set(PLUGIN, source.view, OWNER, true);
  core.activate();
  await vi.waitFor(() => expect(core.plugins.hostFor(PLUGIN).runs(PLUGIN)).toBe(true));
  return { core, dir, packageDir, handled, open };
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
      expect(reopened.bots.get(childId)?.profile.tab).toBeUndefined();
      expect(reopened.corePluginWorld.tabs.list(OWNER)[0]?.bot).toEqual({ mode: "owner" });
    } finally {
      if (reopened) await reopened.shutdown();
      else await core.shutdown();
    }
  });

  it("rejects external links, directories and FIFOs as plugin instructions", async () => {
    const { core, packageDir, dir } = await openFixture();
    try {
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
});
