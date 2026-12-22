// app_restart_bot (user decision 2026-12-22): the developer project's head restarts bots the user names, by the same
// `bot.restart` command as the left column's right-click menu. It only schedules: no status ever says it has restarted.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APP_RESTART_BOT_TOOL, appRestartBotTool } from "../../src/core/app-tools/restart-bot";
import { tabMcpTools } from "../../src/core/app-tools/tab-tools";
import { codexWorkerTools } from "../../src/core/agent/codex-types";
import { isBotTool } from "../../src/core/bot-tools";
import { saveProjectRow } from "../../src/core/projects";
import { Core } from "../../src/core/server";
import { Layout } from "../../src/core/store/workspace";
import type { Bot } from "../../src/core/bot";
import { tempDir } from "../helpers";

const BOTLING = "98BDBF26-850C-4521-AEB4-CCF9073E8BD0";
const SHOP = "6AC64E3A-C7D7-4000-8000-000000000001";
const SHOP_TOO = "6AC64E3A-C7D7-4000-8000-000000000002";

const cores: Core[] = [];
const faked: Bot[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const bot of faked.splice(0)) { bot.turn = null; bot.head = null; }
  for (const core of cores.splice(0)) await core.shutdown();
});

interface Row { bot: string; id?: string; name?: string; status: string; reason?: string; candidates?: { id: string; name: string }[] }

function fixture({ developer = true, twins = false }: { developer?: boolean; twins?: boolean } = {}) {
  const dir = tempDir("app-restart-bot");
  const rows = [{ id: BOTLING, name: "botling" }, { id: SHOP, name: "shop" }, ...(twins ? [{ id: SHOP_TOO, name: "Shop" }] : [])];
  for (const row of rows) {
    const folder = tempDir("app-restart-bot-project");
    mkdirSync(join(folder, ".bot"), { recursive: true });
    saveProjectRow(dir, { ...row, folder, avatar: "cloud" });
  }
  writeFileSync(Layout.settings(dir), JSON.stringify({ developerMode: developer, developerProjectID: BOTLING }));
  const core = new Core({ dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true,
    routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
  cores.push(core);
  core.activated = true;
  const botling = core.bot(BOTLING), shop = core.bot(SHOP);
  const tool = async (bot: Bot, bots: unknown, caller: "coordinator" | "worker" = "coordinator") =>
    (await bot.botTool(APP_RESTART_BOT_TOOL, { bots }, caller) as { results: Row[] }).results;
  const listed = (bot: Bot) => (bot.options.tabTools?.() ?? []).map((each) => each.name);
  return { core, botling, shop, tool, listed };
}

/** A head that is running, without a process: what `restartNow` looks at. */
function awake(bot: Bot) {
  const head = { running: true, pid: 0, stop: vi.fn(), interrupt: vi.fn(), send: vi.fn() };
  bot.head = head as unknown as Bot["head"];
  faked.push(bot);
  return head;
}

describe("app_restart_bot", () => {
  it("is a bot tool with one short description, never in a worker's list, and says it only schedules", () => {
    expect(isBotTool(APP_RESTART_BOT_TOOL)).toBe(true);
    const tool = appRestartBotTool();
    expect(tool.name).toBe("app_restart_bot");
    expect(tool.description).toMatch(/only when the user asks/i);
    expect(tool.description).toMatch(/schedules/i);
    expect(tool.description.length).toBeLessThan(700);
    expect(tabMcpTools([tool], true)).toEqual([]);
    expect(codexWorkerTools([tool]).map((each) => (each as { name: string }).name)).not.toContain("app_restart_bot");
  });

  it("is offered only to the developer project's head while developer mode is on", () => {
    const h = fixture();
    expect(h.listed(h.botling)).toContain("app_restart_bot");
    expect(h.listed(h.shop)).not.toContain("app_restart_bot");
    const off = fixture({ developer: false });
    expect(off.listed(off.botling)).not.toContain("app_restart_bot");
  });

  it("restarts by name or id through bot.restart, as the right-click menu does", async () => {
    const h = fixture();
    const head = awake(h.shop);
    const handle = vi.spyOn(h.core, "handle");
    const [row] = await h.tool(h.botling, [" Shop "]);
    expect(row).toEqual({ bot: " Shop ", id: SHOP, name: "shop", status: "next-message" });
    expect(handle.mock.calls[0]![0]).toEqual({ type: "bot.restart", botId: SHOP });
    expect(h.shop.restartPending).toBe(true);
    expect(h.shop.freshSessionPending).toBe(true);
    expect(head.stop).not.toHaveBeenCalled();
    const [byId] = await h.tool(h.botling, [SHOP.toLowerCase()]);
    expect(byId).toMatchObject({ id: SHOP, status: "next-message" });
  });

  it("says not-running for a bot with no process", async () => {
    const h = fixture();
    expect(await h.tool(h.botling, ["shop"])).toEqual([{ bot: "shop", id: SHOP, name: "shop", status: "not-running" }]);
  });

  it("says waiting-for-work while the bot's own work runs, and cuts nothing off", async () => {
    const h = fixture();
    const head = awake(h.shop);
    vi.spyOn(h.shop, "restartWorkRunning", "get").mockReturnValue(true);
    expect((await h.tool(h.botling, ["shop"]))[0]!.status).toBe("waiting-for-work");
    expect(head.stop).not.toHaveBeenCalled();
    expect(head.interrupt).not.toHaveBeenCalled();
  });

  it("restarts itself the same way: the reply being written is not cut off", async () => {
    const h = fixture();
    const head = awake(h.botling);
    const turn = { origin: "user", open: true } as unknown as NonNullable<Bot["turn"]>;
    h.botling.turn = turn;
    expect((await h.tool(h.botling, ["botling"]))[0]!.status).toBe("waiting-for-work");
    expect(h.botling.turn).toBe(turn);
    expect(h.botling.head).toBe(head);
    expect(head.stop).not.toHaveBeenCalled();
    expect(head.interrupt).not.toHaveBeenCalled();
  });

  it("answers each of several: an unknown name is refused, the others still go", async () => {
    const h = fixture();
    const rows = await h.tool(h.botling, ["nobody", "shop", "main"]);
    expect(rows.map((row) => row.status)).toEqual(["refused", "not-running", "not-running"]);
    expect(rows[0]!.reason).toMatch(/no bot/i);
  });

  it("refuses a name two bots have and lists them", async () => {
    const h = fixture({ twins: true });
    const handle = vi.spyOn(h.core, "handle");
    const [row] = await h.tool(h.botling, ["shop"]);
    expect(row!.status).toBe("refused");
    expect(row!.candidates!.map((each) => each.id).sort()).toEqual([SHOP, SHOP_TOO]);
    expect(handle).not.toHaveBeenCalled();
    expect((await h.tool(h.botling, [SHOP_TOO]))[0]!.status).toBe("not-running");
  });

  it("keeps bot.restart's own refusal (a read-only bot)", async () => {
    const h = fixture();
    vi.spyOn(h.shop, "readOnly", "get").mockReturnValue(true);
    const [row] = await h.tool(h.botling, ["shop"]);
    expect(row).toMatchObject({ status: "refused", id: SHOP });
    expect(row!.reason).toMatch(/read-only/i);
  });

  it("refuses another bot, a worker and a stale head", async () => {
    const h = fixture();
    const handle = vi.spyOn(h.core, "handle");
    await expect(h.tool(h.shop, ["botling"])).rejects.toThrow(/developer/i);
    await expect(h.tool(h.botling, ["shop"], "worker")).rejects.toThrow(/worker/i);
    const headRun = h.botling.headRun as unknown as { botTool(head: unknown, name: string, args: Record<string, unknown>, caller?: string): Promise<unknown> };
    await expect(headRun.botTool({ running: false, pid: 0 }, APP_RESTART_BOT_TOOL, { bots: ["shop"] }, "coordinator")).rejects.toThrow(/active coordinator head/);
    expect(handle).not.toHaveBeenCalled();
  });

  it("checks the gate again before each restart", async () => {
    const h = fixture();
    const real = h.core.handle.bind(h.core);
    const handle = vi.spyOn(h.core, "handle").mockImplementationOnce(async (command, signal) => {
      const result = await real(command, signal);
      h.core.changeSetting({ key: "developerMode", value: false });
      return result;
    });
    const rows = await h.tool(h.botling, ["shop", "botling"]);
    expect(rows.map((row) => row.status)).toEqual(["not-running", "refused"]);
    expect(rows[1]!.reason).toMatch(/developer mode/i);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it("needs a list of names", async () => {
    const h = fixture();
    for (const bots of [undefined, "shop", [], [1], [""]]) await expect(h.tool(h.botling, bots)).rejects.toThrow(/bots/);
  });
});
