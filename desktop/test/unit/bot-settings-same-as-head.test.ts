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
import { fake, fakeClient, setReactActEnvironment } from "../helpers/typed-fakes";
import { defaultsChange, ownChoices, sameAsHead } from "../../src/renderer/bot-defaults";
import type { BotSettingsView, BotView } from "../../src/contract";

const bot = fake<BotView>({ id: "math", name: "Math", role: "main", heads: ["claude"], phase: "awake", working: false, approvals: 0, unread: 0, avatar: "star", subagentRows: [] });
const view = (extra: Partial<BotSettingsView>) => fake<BotSettingsView>({ botId: "b", engines: ["claude"], primary: null, primaryEffective: "claude", model: null, effort: null, efforts: {} as BotSettingsView["efforts"], subagentModel: null, subagentEffort: null, codexModel: null, agyModel: null, codexWorkers: null, agyWorkerModel: null, agyWorkerEffort: null, ...extra });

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
    setReactActEnvironment(true);
    const props = fake<RightPanelProps>({
      bot, bots: [bot], waiting: { items: [], doing: {} }, look: "original", status: { key: "idle", text: "Idle" }, results: [], watching: null, collapsed: false,
      onSelect() {}, onIgnore() {}, onOpenResult() {}, onOpenSubagent() {}, onUnsettle() {}, onSettings() {}, onCloseSettings() {}, onExpand() {},
      showingSettings: true, settingsPage: createElement("div", null, "page"),
    });
    await act(async () => root.render(createElement(RightPanel, props)));
    try {
      expect(host.querySelector(".detail-head")!.textContent).toBe("Math settings");
    } finally { await act(async () => root.unmount()); host.remove(); setReactActEnvironment(false); }
  });
});

it.each([
  { lang: "en", label: "Workers’ model", routing: "App default routing", override: "Override", picker: "Claude workers' model", help: "explicitly to Claude", routedEffort: "Medium effort", effortPicker: "Claude workers' effort" },
  { lang: "zh-Hant", label: "Worker 模型", routing: "全域預設路由", override: "自訂", picker: "Claude Worker 模型", help: "明確派工到 Claude", routedEffort: "思考強度：中", effortPicker: "Claude Worker 思考強度" },
] as const)("shows a single workers’ model row and preserves the engine picker in $lang", async ({ lang, label, routing, override, picker, help, routedEffort, effortPicker }) => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  setReactActEnvironment(true);
  let botPrefs = view({ model: "opus", subagentModel: "sonnet", subagentEffort: "high", engines: ["claude", "codex", "agy"], codexWorkers: { model: "gpt-6.2-sol", effort: null, fast: null }, agyWorkerModel: "gemini-4" });
  const changes: unknown[] = [];
  const client = fakeClient(async (command) => {
    if (command.type === "bot.settings") return botPrefs;
    if (command.type === "bot.configure") {
      changes.push(command);
      botPrefs = { ...botPrefs, subagentModel: typeof command.subagentModel === "string" ? command.subagentModel : null };
      return botPrefs;
    }
    if (command.type === "engine.models" && command.engine === "claude") return {
      status: "ready", source: "Claude Code", models: [{ id: "opus", name: "Opus" }, { id: "sonnet", name: "Sonnet" }],
    };
    return null;
  });
  const render = (model: string) => act(async () => root.render(createElement(BotSettings, {
    bot, client, settings: settingsView({ agyWorkerModelDefault: "gemini-4", workerRoutes: { claude: { engine: "codex", model, effort: "medium" },
      agy: { engine: "agy", model: "gemini-route", effort: "medium" },
    } }, lang),
  })));
  const section = (engine: string) => host.querySelector(`section.bot-engine[aria-label="${engine}"]`)!;
  try {
    await render("gpt-6.2-sol");
    const claude = section("Claude");
    const row = claude.querySelector(".bot-worker-model")!;
    const summary = row.querySelector(".bot-worker-route")!;
    expect(row.querySelector(".settings-label")?.textContent).toBe(label);
    expect(summary.textContent).toContain("gpt-6.2-sol");
    expect(summary.textContent).toContain(routing);
    expect(summary.textContent).toContain(routedEffort);
    expect(summary.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe("Codex");
    expect([...claude.querySelectorAll(".settings-label")].filter((node) => node.textContent?.startsWith(label))).toHaveLength(1);
    const details = row.querySelector("details")!;
    expect(details.open).toBe(false);
    const disclosure = details.querySelector("summary")!;
    expect(disclosure.firstChild?.textContent).toBe(label);
    expect(disclosure.querySelector(".settings-tag")?.textContent).toBe(override);
    expect(details.textContent).toContain(help);
    expect(details.querySelector<HTMLSelectElement>(`select[aria-label="${effortPicker}"]`)?.value).toBe("high");
    expect(claude.querySelectorAll(`select[aria-label="${effortPicker}"]`)).toHaveLength(1);
    details.open = true;
    const engineModel = details.querySelector<HTMLSelectElement>(`select[aria-label="${picker}"]`)!;
    expect(engineModel.value).toBe("sonnet");
    await act(async () => {
      engineModel.value = "opus";
      engineModel.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(changes).toEqual([{ type: "bot.configure", botId: bot.id, subagentModel: "opus" }]);
    expect(summary.textContent).toContain("gpt-6.2-sol");
    await render("gpt-6.2-astra");
    expect(summary.textContent).toContain("gpt-6.2-astra");

    const agy = section("Antigravity");
    expect(agy.querySelector(".bot-worker-route strong")?.textContent).toBe("gemini-route");
    expect(agy.querySelector("details")?.open).toBe(false);
    expect(agy.querySelector("summary .settings-tag")).toBeNull();
    expect(agy.querySelector("details")?.textContent).not.toContain(help);
    const codex = section("Codex");
    expect(codex.querySelector("details")).toBeNull();
    expect(codex.querySelector<HTMLSelectElement>(`select[aria-label="Codex ${lang === "en" ? "workers' model" : "Worker 模型"}"]`)?.value).toBe("gpt-6.2-sol");
  } finally { await act(async () => root.unmount()); host.remove(); setReactActEnvironment(false); }
});

it("shows a project workerRoute override over global workerRoutes and clears it back to global defaults", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  setReactActEnvironment(true);
  let botPrefs = view({
    engines: ["claude"],
    workerRoute: { engine: "codex", model: "gpt-5.3-codex", effort: "high" },
  });
  const changes: unknown[] = [];
  const client = fakeClient(async (command) => {
    if (command.type === "bot.settings") return botPrefs;
    if (command.type === "bot.configure") {
      changes.push(command);
      botPrefs = { ...botPrefs, workerRoute: command.workerRoute === null ? undefined : botPrefs.workerRoute };
      return botPrefs;
    }
    return { status: "ready", source: "test", models: [] };
  });
  try {
    await act(async () => root.render(createElement(BotSettings, {
      bot,
      client,
      settings: settingsView({ workerRoutes: { claude: { engine: "agy", model: "gemini-4-flash", effort: "low" } } }),
    })));
    const claude = host.querySelector('section.bot-engine[aria-label="Claude"]')!;
    const summary = claude.querySelector(".bot-worker-route")!;
    expect(summary.textContent).toContain("gpt-5.3-codex");
    expect(summary.textContent).toContain("High effort");
    expect(summary.textContent).not.toContain("App default routing");
    expect(summary.querySelector(".settings-tag")?.textContent).toBe("Override");
    expect(summary.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe("Codex");
    const clearBtn = summary.querySelector<HTMLButtonElement>("button.settings-link")!;
    expect(clearBtn).toBeTruthy();
    await act(async () => { clearBtn.click(); });
    expect(changes).toEqual([{ type: "bot.configure", botId: bot.id, workerRoute: null }]);
    expect(claude.querySelector(".bot-worker-route")?.textContent).toContain("gemini-4-flash");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    setReactActEnvironment(false);
  }
});

it("includes project workerRoute in ownChoices and clears it in defaultsChange", () => {
  const app = settingsView({});
  const withRoute = view({ workerRoute: { engine: "codex", model: "gpt-5.3-codex", effort: "high" } });
  expect(ownChoices(withRoute, app)).toContain("Worker default: Codex · gpt-5.3-codex · High");
  expect(defaultsChange(withRoute, app, "claude").workerRoute).toBeNull();
  expect(defaultsChange(view({}), app).workerRoute).toBeNull();
});
