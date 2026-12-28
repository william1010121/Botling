// app_settings (user decision 2026-12-20): the developer project's head reads and changes every app setting, permission
// switches included, only while developer mode is on. A change goes the Settings page's own way (`changeSetting`: same
// validation, settings.json, the `settings.updated` event); the gate is checked again at every call.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Event, SettingsView } from "../../src/contract";
import { APP_SETTINGS_TOOL, appSettingsTool } from "../../src/core/app-tools/app-settings";
import { tabMcpTools } from "../../src/core/app-tools/tab-tools";
import { codexWorkerTools, managedSignature } from "../../src/core/agent/codex-types";
import { isBotTool } from "../../src/core/bot-tools";
import { saveProjectRow } from "../../src/core/projects";
import { Core } from "../../src/core/server";
import { Layout } from "../../src/core/store/workspace";
import { tempDir } from "../helpers";

const BOTLING = "98BDBF26-850C-4521-AEB4-CCF9073E8BD0";
const SHOP = "6AC64E3A-C7D7-4000-8000-000000000001";

const cores: Core[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const core of cores.splice(0)) await core.shutdown(); });

function fixture({ developer = true }: { developer?: boolean } = {}) {
  const dir = tempDir("app-settings");
  const botlingFolder = tempDir("app-settings-botling"), shopFolder = tempDir("app-settings-shop");
  for (const folder of [botlingFolder, shopFolder]) mkdirSync(join(folder, ".bot"), { recursive: true });
  saveProjectRow(dir, { id: BOTLING, name: "botling", folder: botlingFolder, avatar: "triangle" });
  saveProjectRow(dir, { id: SHOP, name: "shop", folder: shopFolder, avatar: "cloud" });
  writeFileSync(Layout.settings(dir), JSON.stringify({ developerMode: developer, developerProjectID: BOTLING }));
  const events: Event[] = [];
  const core = new Core({ dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit(message) { if ("event" in message) events.push(message.event); }, deferStartup: true,
    routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
  cores.push(core);
  core.activated = true;
  const botling = core.bot(BOTLING), shop = core.bot(SHOP);
  const main = [...core.bots.values()].find((bot) => bot.profile.role === "main")!;
  const saved = () => JSON.parse(readFileSync(Layout.settings(dir), "utf8")) as Record<string, unknown>;
  const updates = () => events.flatMap((event) => event.type === "settings.updated" ? [event.settings as SettingsView] : []);
  const tool = (bot: typeof botling, args: Record<string, unknown>, caller: "coordinator" | "worker" = "coordinator") =>
    bot.botTool(APP_SETTINGS_TOOL, args, caller);
  const listed = (bot: typeof botling) => (bot.options.tabTools?.() ?? []).map((each) => each.name);
  return { dir, core, botling, shop, main, saved, updates, tool, listed };
}

describe("app_settings: the developer project's head changes the user's app settings", () => {
  it("is a bot tool answered in the core, the same words for every engine, never in a worker's list", () => {
    expect(isBotTool(APP_SETTINGS_TOOL)).toBe(true);
    const tool = appSettingsTool();
    expect(tool.name).toBe("app_settings");
    expect(tool.description).toContain("real");
    expect(tool.workers).toBeUndefined();
    // Workers (Claude worker MCP, agy worker bridge, Codex worker threads) filter it out; a Codex coordinator lists it.
    expect(tabMcpTools([tool], true)).toEqual([]);
    expect(codexWorkerTools([tool]).map((each) => (each as { name: string }).name)).not.toContain("app_settings");
    expect(managedSignature({ extraTools: [tool], tabToolStamp: "x" })).toContain("\"app_settings\"");
    // The schema lists every Settings page key (42 kinds).
    const schema = tool.inputSchema as { properties: { change: { properties: { key: { enum: string[] } } } } };
    expect(schema.properties.change.properties.key.enum).toHaveLength(42);
    expect(schema.properties.change.properties.key.enum).toContain("claudeBypassPermissions");
    expect(schema.properties.change.properties.key.enum).not.toContain("resultPublishing");
    // value is typed (a string of JSON text): an untyped property is coerced or refused by some engines' schema paths.
    expect((schema.properties.change.properties as unknown as { value: { type: string } }).value.type).toBe("string");
  });

  it("is offered only to the developer project's head while developer mode is on", () => {
    const h = fixture();
    expect(h.listed(h.botling)).toContain("app_settings");
    expect(h.listed(h.shop)).not.toContain("app_settings");
    expect(h.listed(h.main)).not.toContain("app_settings");
    const off = fixture({ developer: false });
    expect(off.listed(off.botling)).not.toContain("app_settings");
  });

  it("reads the Settings page's view", async () => {
    const h = fixture();
    const read = await h.tool(h.botling, { action: "read" }) as { settings: SettingsView };
    expect(read.settings).toEqual(h.core.settingsNow());
    expect(read.settings.developerMode).toBe(true);
  });

  it("changes a setting the Settings page's way: saved, told to every window as settings.updated", async () => {
    const h = fixture();
    const result = await h.tool(h.botling, { action: "change", change: { key: "appTheme", value: "light" } }) as { settings: SettingsView };
    expect(result.settings.appTheme).toBe("light");
    expect(h.core.settingsNow().appTheme).toBe("light");
    expect(h.updates().at(-1)?.appTheme).toBe("light");
    // Other keys kept (writeSettings over the read file).
    expect(h.saved().developerProjectID).toBe(BOTLING);
    // workerCacheWindow, a nested value.
    await h.tool(h.botling, { action: "change", change: { key: "workerCacheWindow", value: { model: "claude/opus", window: 600 } } });
    expect(h.updates().length).toBe(2);
  });

  it("reads value as JSON text first, then as the bare string", async () => {
    const h = fixture();
    await h.tool(h.botling, { action: "change", change: { key: "rightPanelPinned", value: "true" } });
    expect(h.core.settingsNow().rightPanelPinned).toBe(true);
    await h.tool(h.botling, { action: "change", change: { key: "workerCacheWindow", value: JSON.stringify({ model: "claude/opus", window: 600 }) } });
    expect(h.saved().workerCacheWindow).toEqual({ "claude/opus": 600 });
    await h.tool(h.botling, { action: "change", change: { key: "agyWorkerModel", value: "gemini-test-model" } });
    expect(h.core.settingsNow().agyWorkerModel).toBe("gemini-test-model");
    // "null" is null (back to the default), never a model named "null".
    await h.tool(h.botling, { action: "change", change: { key: "agyWorkerModel", value: "null" } });
    expect(h.core.settingsNow().agyWorkerModel).not.toBe("null");
    expect(h.saved().agyWorkerModel ?? null).toBeNull();
    // Bare and quoted strings alike.
    await h.tool(h.botling, { action: "change", change: { key: "appTheme", value: "light" } });
    expect(h.core.settingsNow().appTheme).toBe("light");
    await h.tool(h.botling, { action: "change", change: { key: "appTheme", value: "\"system\"" } });
    expect(h.core.settingsNow().appTheme).toBe("system");
  });

  it("refuses a call from a head that is no longer the bot's active one (BotHead.botTool)", async () => {
    const h = fixture();
    const headRun = h.botling.headRun as unknown as { botTool(head: unknown, name: string, args: Record<string, unknown>, caller?: string): Promise<unknown> };
    const stale = { running: false, pid: 0 };
    await expect(headRun.botTool(stale, APP_SETTINGS_TOOL, { action: "change", change: { key: "appTheme", value: "light" } }, "coordinator"))
      .rejects.toThrow(/active coordinator head/);
    expect(h.updates()).toEqual([]);
  });

  it("reloads the old and the new developer bot when the developer project moves, and no bot for another change", async () => {
    const h = fixture();
    const botling = vi.spyOn(h.botling, "reloadPlugins"), shop = vi.spyOn(h.shop, "reloadPlugins");
    await h.tool(h.botling, { action: "change", change: { key: "appTheme", value: "light" } });
    expect([botling.mock.calls.length, shop.mock.calls.length]).toEqual([0, 0]);
    await h.tool(h.botling, { action: "change", change: { key: "developerProject", value: SHOP } });
    expect([botling.mock.calls.length, shop.mock.calls.length]).toEqual([1, 1]);
  });

  it("changes a permission switch too (claudeBypassPermissions)", async () => {
    const h = fixture();
    expect(h.core.settingsNow().claudeBypassPermissions).toBe(false);
    await h.tool(h.botling, { action: "change", change: { key: "claudeBypassPermissions", value: true } });
    expect(h.core.settingsNow().claudeBypassPermissions).toBe(true);
    expect(h.saved().claudeBypassPermissions).toBe(true);
  });

  it("refuses an invalid change with the reason, and changes nothing", async () => {
    const h = fixture();
    await expect(h.tool(h.botling, { action: "change", change: { key: "appTheme", value: "pink" } })).rejects.toThrow(/appTheme|value/);
    await expect(h.tool(h.botling, { action: "change", change: { key: "noSuchSetting", value: 1 } })).rejects.toThrow(/key/);
    await expect(h.tool(h.botling, { action: "change" })).rejects.toThrow(/change/);
    await expect(h.tool(h.botling, { action: "delete" })).rejects.toThrow(/action/);
    // changeSetting's own check (an Antigravity path that is not there) comes back as the error text.
    await expect(h.tool(h.botling, { action: "change", change: { key: "agyAcpPath", value: "/no/such/agy" } })).rejects.toThrow();
    expect(h.updates()).toEqual([]);
    expect(h.core.settingsNow().appTheme).toBe("dark");
  });

  it("refuses another project's bot, the main bot and a worker", async () => {
    const h = fixture();
    const change = { action: "change", change: { key: "appTheme", value: "light" } };
    await expect(h.tool(h.shop, change)).rejects.toThrow(/developer/i);
    await expect(h.tool(h.main, change)).rejects.toThrow(/developer/i);
    await expect(h.tool(h.botling, change, "worker")).rejects.toThrow(/developer|worker/i);
    await expect(h.tool(h.shop, { action: "read" })).rejects.toThrow(/developer/i);
    expect(h.updates()).toEqual([]);
  });

  it("checks developer mode again at the call: off since the session started, it refuses; the tool leaves the list", async () => {
    const h = fixture();
    const stampOn = h.botling.options.tabToolStamp?.();
    expect(h.listed(h.botling)).toContain("app_settings");
    // Turned off on the Settings page meanwhile (the head still lists it until it restarts).
    await h.core.handle({ type: "settings.set", change: { key: "developerMode", value: false } }, new AbortController().signal);
    await expect(h.tool(h.botling, { action: "read" })).rejects.toThrow(/developer mode/i);
    await expect(h.tool(h.botling, { action: "change", change: { key: "developerMode", value: true } })).rejects.toThrow(/developer mode/i);
    expect(h.core.settingsNow().developerMode).toBe(false);
    expect(h.listed(h.botling)).not.toContain("app_settings");
    // The stamp changed, so the head reloads its tools before its next message.
    expect(h.botling.options.tabToolStamp?.()).not.toBe(stampOn);
  });

  it("may turn developer mode off itself; the next call is refused", async () => {
    const h = fixture();
    await h.tool(h.botling, { action: "change", change: { key: "developerMode", value: false } });
    expect(h.core.settingsNow().developerMode).toBe(false);
    await expect(h.tool(h.botling, { action: "read" })).rejects.toThrow(/developer mode/i);
  });

  it("follows the developer project when it moves to another bot", async () => {
    const h = fixture();
    await h.tool(h.botling, { action: "change", change: { key: "developerProject", value: SHOP } });
    expect(h.listed(h.shop)).toContain("app_settings");
    expect(h.listed(h.botling)).not.toContain("app_settings");
    await expect(h.tool(h.botling, { action: "read" })).rejects.toThrow(/developer/i);
    expect((await h.tool(h.shop, { action: "read" }) as { settings: SettingsView }).settings.developerProject).toBe(SHOP);
  });
});
