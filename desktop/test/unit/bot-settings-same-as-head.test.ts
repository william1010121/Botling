// @vitest-environment jsdom
// The bot settings page says whose settings they are, and "Same as head" names the head's model and effort that the
// bot's workers then run on (the Workers tab lists the parent's and sibling sub bots' workers next to them, so a page
// that only said "Settings" and "Same as head" read as the settings of the worker you were looking at).
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { RightPanel, type RightPanelProps } from "../../src/renderer/RightPanel";
import { BotSettings } from "../../src/renderer/BotPanelSettings";
import { settingsView } from "../../src/core/settings";
import type { Client } from "../../src/renderer/client";
import { sameAsHead } from "../../src/renderer/bot-defaults";
import type { BotSettingsView, BotView } from "../../src/contract";

const bot = { id: "math", name: "Math", role: "main", heads: ["claude"], phase: "awake", working: false, approvals: 0, unread: 0, avatar: "star", subagentRows: [] } as unknown as BotView;
const view = (extra: Partial<BotSettingsView>) => ({ botId: "b", engines: ["claude"], primary: null, primaryEffective: "claude", model: null, effort: null, efforts: {}, subagentModel: null, subagentEffort: null, codexModel: null, agyModel: null, codexWorkers: null, agyWorkerModel: null, agyWorkerEffort: null, ...extra }) as unknown as BotSettingsView;

describe("Same as head", () => {
  it("names the head's own model and effort", () => {
    const v = view({ model: "opus", efforts: { claude: "medium" } as BotSettingsView["efforts"] });
    expect(sameAsHead(v, "claude", "workerModel")).toBe("Same as head (Opus)");
    expect(sameAsHead(v, "claude", "workerModel", (id) => (id === "opus" ? "Opus 5.5" : null))).toBe("Same as head (Opus 5.5)");
    expect(sameAsHead(v, "claude", "workerEffort")).toBe("Same as head (Medium)");
  });
  it("with no head choice of its own, names the engine's default", () => {
    expect(sameAsHead(view({}), "claude", "workerModel")).toBe("Same as head (Claude default)");
    expect(sameAsHead(view({}), "claude", "workerEffort")).toBe("Same as head (Default)");
    expect(sameAsHead(view({ effort: "high" }), "claude", "workerEffort")).toBe("Same as head (High)");
    expect(sameAsHead(view({ codexModel: "gpt-6" }), "codex", "workerModel")).toBe("Same as head (gpt-6)");
  });
});

describe("the settings page's header", () => {
  it("names the bot whose settings these are", async () => {
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host);
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const props = {
      bot, bots: [bot], waiting: { items: [], doing: {} }, look: "original", status: { key: "idle", text: "Idle" }, results: [], watching: null, collapsed: false,
      onSelect() {}, onIgnore() {}, onOpenResult() {}, onOpenSubagent() {}, onUnsettle() {}, onSettings() {}, onCloseSettings() {}, onExpand() {},
      showingSettings: true, settingsPage: createElement("div", null, "page"),
    } as unknown as RightPanelProps;
    await act(async () => root.render(createElement(RightPanel, props)));
    try {
      expect(host.querySelector(".detail-head")!.textContent).toBe("Math settings");
    } finally { await act(async () => root.unmount()); host.remove(); (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false; }
  });
});

it("shows the live dispatch default separately from the engine's editable worker model", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const botPrefs = view({ model: "opus", subagentModel: "sonnet" });
  const client = { request: async ({ type }: { type: string }) => type === "bot.settings" ? botPrefs : null } as unknown as Client;
  const render = (model: string) => act(async () => root.render(createElement(BotSettings, {
    bot, client, settings: settingsView({ workerRoutes: { claude: { engine: "codex", model, effort: "medium" } } }, "zh-Hant"),
  })));
  try {
    await render("gpt-6.2-sol");
    const row = [...host.querySelectorAll(".settings-row")].find((node) => node.textContent?.includes("派工模型"));
    expect(row?.textContent).toContain("預設（gpt-6.2-sol）");
    expect(row?.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe("Codex");
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="Claude workers\' model"]')?.value).toBe("sonnet");
    await render("gpt-6.2-astra");
    expect(row?.textContent).toContain("預設（gpt-6.2-astra）");
  } finally { await act(async () => root.unmount()); host.remove(); (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false; }
});
