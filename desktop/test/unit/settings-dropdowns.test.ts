// @vitest-environment jsdom
// Settings' model, effort and permission choices (Settings → Models & workers, Permissions) and a bot's own settings
// panel. Models are dropdowns; in Settings efforts are segmented controls with only the engine's levels, in the bot panel
// dropdowns. Codex prefers live discovery to `codex.models`; a saved model the list lacks stays.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { BotSettings, SettingsSheet } from "../../src/renderer/Settings";
import { claudeHint } from "../../src/renderer/ModelsWorkers";
import type { Client } from "../../src/renderer/client";
import type { BotSettingsView, BotView, PluginsView, SettingsChange, SettingsView } from "../../src/contract";
import { applySetting, settingsView } from "../../src/core/settings";
import { loadSettingsShell, type SettingsShell } from "../settings-shell";
import { pendingPromises } from "../helpers/wait-d";
import { effortIgnored, supportedEfforts } from "../../../Web/src/composer-models";
// Settings draws only from the settings plugin's slots (M7-02d): a test that renders it loads the plugin as the shell does.
let settingsShell: SettingsShell;
beforeEach(async () => { settingsShell = await loadSettingsShell(); });
afterEach(async () => { await settingsShell.stop(); });

type Setting = PluginsView["plugins"][number]["settings"][number];
type SettingValues = Record<string, Setting["value"]>;

/** Contributions consumed by the host's summary controls in these tests. */
function plugins(values: SettingValues = {}, enabled = true): PluginsView {
  const defaults: Required<Pick<Setting, "key" | "type" | "title" | "default">>[] = [
    { key: "botling.catchup.model", type: "string", title: "Summary model", default: "gpt-6-luna" },
    { key: "botling.catchup.engine", type: "enum", title: "Summary model engine", default: "codex" },
    { key: "botling.catchup.unread", type: "boolean", title: "Summarize unread messages", default: false },
    { key: "botling.catchup.interval", type: "boolean", title: "Summarize between your messages", default: false },
  ];
  const settings = defaults.map((setting) => ({
    ...setting, options: setting.type === "enum" ? ["codex", "claude", "agy"] : [],
    secret: false, set: true, hidden: true,
    value: Object.hasOwn(values, setting.key) ? values[setting.key] : setting.default,
  }));
  return { plugins: [{ name: "botling.catchup", title: "Chat summaries", version: "1.0.0", description: null, enabled, failure: null, installedFrom: null, builtIn: false, permissions: [], parts: ["web", "host"], settings, commands: [], panels: [] }], broken: [], host: { running: true, problem: null }, secretsProblem: null };
}

const MODELS = [
  { id: "gpt-6-luna", name: "GPT-6 Luna", isDefault: true, efforts: null },
  { id: "gpt-6-sol", name: "GPT-6 Sol", isDefault: false, efforts: null },
];

/** Requests the fake clients have not answered yet: `render` waits for these to drain (the event), not for a timer. */
const pending = pendingPromises();
let tracked = 0;
function track<T>(answer: Promise<T>): Promise<T> {
  tracked++;
  return pending.track(answer);
}

function fakeClient(raw: Record<string, unknown>, sent: unknown[], botView?: BotSettingsView, extra: Partial<SettingsView> = {},
  codex = { cached: MODELS, live: MODELS }, agy: readonly { id: string; name: string; isDefault: boolean; efforts: string[] | null }[] = MODELS) {
  let settings = raw;
  let bot = botView;
  return {
    request: (cmd: any) => track((async () => {
      sent.push(cmd);
      if (cmd.type === "engine.models") {
        const models = cmd.engine === "claude"
          ? ["haiku", "sonnet", "opus"].map(id => ({ id, name: id, isDefault: false, efforts: null }))
          : cmd.engine === "codex" ? codex.live : cmd.engine === "agy" ? agy : MODELS;
        return { status: "ready", models, source: cmd.engine, message: "Runtime catalog" };
      }
      if (cmd.type === "codex.models") return { models: codex.cached };
      if (cmd.type === "agy.runtime.check") return { saved: null, override: null, effective: null, valid: false, message: "Runtime not configured." };
      if (cmd.type === "settings.get") return { ...settingsView(settings), ...extra };
      if (cmd.type === "settings.set") { settings = applySetting(settings, cmd.change as SettingsChange); return { ...settingsView(settings), ...extra }; }
      if (cmd.type === "bot.settings") return bot;
      if (cmd.type === "plugins.setting") return plugins({ [cmd.key]: cmd.value });
      if (cmd.type === "heads.set") { bot = { ...bot!, engines: cmd.engines }; return {}; }
      if (cmd.type === "bot.configure") { const { type: _type, botId: _id, ...change } = cmd; bot = { ...bot!, ...change }; return bot; }
      throw new Error(`unexpected ${cmd.type}`);
    })()),
  } as unknown as Client;
}

async function render(element: ReturnType<typeof createElement>) {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  await act(async () => root.render(element));
  // Until every request the page made has been answered and drawn (an answer can make the page ask again).
  for (let seen = -1; seen !== tracked;) { seen = tracked; await act(async () => { await pending.drained(); }); }
  return { host, rerender: async (next: ReturnType<typeof createElement>) => { await act(async () => root.render(next)); }, done: async () => { await act(async () => root.unmount()); host.remove(); (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false; } };
}

const select = (host: HTMLElement, label: string) => {
  const found = host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
  if (!found) throw new Error(`no select ${label}`);
  return found;
};
const options = (element: HTMLSelectElement) => [...element.options].map((option) => option.value);
const radios = (host: HTMLElement, label: string) => {
  const group = host.querySelector(`[role="radiogroup"][aria-label="${label}"]`);
  if (!group) throw new Error(`no radiogroup ${label}`);
  return [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
};
const pick = async (host: HTMLElement, label: string, text: string) => act(async () => radios(host, label).find((radio) => radio.textContent === text)!.click());
const tab = async (host: HTMLElement, name: string) => act(async () => [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((one) => one.textContent?.startsWith(name))!.click());
const headings = (host: HTMLElement) => [...host.querySelectorAll(".settings-group-head > h3")].map((heading) => heading.textContent);
/** Text into a controlled input, as typing does (the native setter, then an input event). */
const typeInto = async (input: HTMLInputElement, text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const press = async (input: HTMLElement, key: string, init: KeyboardEventInit = {}) => act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...init })); });
const leave = async (input: HTMLElement) => act(async () => { input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
const box = (host: HTMLElement, label: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${label}: custom model id"]`);
async function choose(element: HTMLSelectElement, value: string) {
  await act(async () => { element.value = value; element.dispatchEvent(new Event("change", { bubbles: true })); });
}

describe("Settings' model, effort and permission choices", () => {
  it("Permissions: one two-step choice per engine, saved independently, with what each step means", async () => {
    const sent: any[] = [];
    const { host, done } = await render(createElement(SettingsSheet, { client: fakeClient({}, sent), settings: null, bot: null, plugins: null, initialSection: "permissions", onClose() {} }));
    try {
      expect(radios(host, "Claude permission").map((radio) => radio.textContent)).toEqual(["Auto", "Full access"]);
      expect(radios(host, "Codex permission").map((radio) => radio.textContent)).toEqual(["Auto", "Full access"]);
      expect(radios(host, "Antigravity permission").map((radio) => radio.textContent)).toEqual(["Ask", "Full access"]);
      const on = (label: string) => radios(host, label).find((radio) => radio.getAttribute("aria-checked") === "true")!.textContent;
      expect(on("Claude permission")).toBe("Auto");
      await pick(host, "Claude permission", "Full access");
      expect(on("Claude permission")).toBe("Full access");
      expect(on("Codex permission")).toBe("Auto");
      await pick(host, "Codex permission", "Full access");
      await pick(host, "Claude permission", "Auto");
      expect(on("Codex permission")).toBe("Full access");
      expect(sent.filter(c => c.type === "settings.set").map(c => c.change)).toEqual([
        { key: "claudeBypassPermissions", value: true }, { key: "codexBypassPermissions", value: true }, { key: "claudeBypassPermissions", value: false },
      ]);
      expect(host.textContent).toContain("Running sessions keep their mode");
      expect(host.textContent).toContain("file or network sandbox");
      expect(host.querySelector('section[aria-label="Codex permissions"]')!.textContent).toContain("In effect: Full access");
    } finally { await done(); }
  });

  it("refreshes both Codex menus on reopen without replacing a saved worker choice", async () => {
    const sol = { id: "gpt-6.2-sol", name: "GPT-6.2-Sol", isDefault: true, efforts: null };
    const astra = { id: "gpt-6.3-astra", name: "GPT-6.3-Astra", isDefault: true, efforts: null };
    const codex = { cached: [sol], live: [sol] };
    const sent: unknown[] = [];
    const raw = { codexWorkersFollow: false, codexWorkerChoice: { model: sol.id, effort: "high", fast: true } };
    const client = fakeClient(raw, sent, undefined, {}, codex);
    const open = () => render(createElement(SettingsSheet, { client, settings: null, bot: { id: "main" } as BotView, plugins: null, initialSection: "models", onClose() {} }));
    const first = await open();
    try {
      await tab(first.host, "Codex");
      expect(select(first.host, "Codex workers model").selectedOptions[0].textContent).toBe("GPT-6.2-Sol (default)");
    } finally { await first.done(); }

    codex.live = [astra, { ...sol, isDefault: false }];
    const { host, done } = await open();
    try {
      await tab(host, "Codex");
      const workers = select(host, "Codex workers model");
      for (const menu of [workers, select(host, "Codex head model")]) {
        expect.soft([...menu.options].slice(1).map(option => [option.value, option.textContent])).toEqual([
          [astra.id, "GPT-6.3-Astra (default)"], [sol.id, "GPT-6.2-Sol"],
        ]);
      }
      expect(workers.value).toBe(sol.id);
      expect(sent).not.toContainEqual(expect.objectContaining({ type: "settings.set" }));
      expect(workers.options[0].textContent).toBe("Same as head");
      await choose(workers, "");
      expect(sent.at(-1)).toMatchObject({ type: "settings.set", change: { key: "codexWorkers", value: { model: null, effort: "high", fast: true } } });
      expect(select(host, "Codex workers model").value).toBe("");
    } finally { await done(); }
  });

  it("Models & workers: Claude's and Codex's workers, the component editor", async () => {
    const sent: any[] = [];
    const raw = { codexWorkersFollow: false, codexWorkerChoice: { model: "gpt-5-old", effort: null, fast: null } };
    const { host, done } = await render(createElement(SettingsSheet, { client: fakeClient(raw, sent, undefined, { claudeAutoCompactWindow: 300_000 }), settings: null, bot: null, plugins: null, initialSection: "models", onClose() {} }));
    try {
      expect(host.querySelector('input[type="text"]')).toBeNull();
      expect(options(select(host, "Claude workers model"))).toEqual(["", "haiku", "sonnet", "opus", "__custom__"]);
      expect(radios(host, "Claude workers effort").map((radio) => radio.textContent)).toEqual(["Same", "Low", "Medium", "High", "Extra high", "Max"]);
      await pick(host, "Claude workers effort", "High");
      expect(sent.at(-1)).toMatchObject({ type: "settings.set", change: { key: "subagentEffort", value: "high" } });
      // The auto-compact window from ~/.claude/settings.json, read-only.
      expect(host.querySelector('[aria-label="Auto-compact window"]')?.textContent).toBe("300K");
      await tab(host, "Codex");
      // The Codex list, after "Same as head", and the saved model it does not have.
      const workers = select(host, "Codex workers model");
      expect(options(workers)).toEqual(["", "gpt-6-luna", "gpt-6-sol", "gpt-5-old"]);
      expect(workers.value).toBe("gpt-5-old");
      expect(workers.options[1].textContent).toBe("GPT-6 Luna (default)");
      await choose(workers, "gpt-6-sol");
      expect(sent.at(-1)).toMatchObject({ type: "settings.set", change: { key: "codexWorkers", value: { model: "gpt-6-sol" } } });
      expect(select(host, "Codex workers model").value).toBe("gpt-6-sol");
      expect(radios(host, "Codex workers effort").map((radio) => radio.textContent)).toEqual(["Same", "Low", "Medium", "High", "Extra high"]);
      await pick(host, "Codex workers effort", "Extra high");
      expect(sent.at(-1)).toMatchObject({ change: { key: "codexWorkers", value: { model: "gpt-6-sol", effort: "xhigh" } } });
      await act(async () => host.querySelector<HTMLInputElement>('input[aria-label="Codex workers fast mode"]')!.click());
      expect(sent.at(-1)).toMatchObject({ change: { key: "codexWorkers", value: { model: "gpt-6-sol", effort: "xhigh", fast: true } } });
      expect(options(select(host, "Component editor's model"))).toEqual(["haiku", "sonnet", "opus", "__custom__"]);
      await choose(select(host, "Component editor's model"), "opus");
      expect(sent.at(-1)).toMatchObject({ change: { key: "componentEditorModel", value: "opus" } });
    } finally { await done(); }
  });

  it("Models & workers: any Claude model id can be typed in (workers, head, component editor); a bad one is refused and not sent", async () => {
    const sent: any[] = [];
    const type = async (input: HTMLInputElement, text: string, key: string) => { await typeInto(input, text); await press(input, key); };
    const { host, done } = await render(createElement(SettingsSheet, { client: fakeClient({ subagentModelDefault: "claude-fable-5-2" }, sent), settings: null, bot: null, plugins: null, initialSection: "models", onClose() {} }));
    try {
      // A saved custom id shows as itself, beside the three quick picks.
      const workers = select(host, "Claude workers model");
      expect(workers.value).toBe("claude-fable-5-2");
      expect(options(workers)).toEqual(["", "haiku", "sonnet", "opus", "claude-fable-5-2", "__custom__"]);
      expect(host.querySelector('input[type="text"]')).toBeNull();
      // "Custom model…" opens a box; a value that is not a Claude model is refused with the reason and nothing is sent.
      const before = sent.length;
      await choose(workers, "__custom__");
      const box = () => host.querySelector<HTMLInputElement>('input[aria-label="Claude workers model: custom model id"]')!;
      expect(box().value).toBe("claude-fable-5-2");
      await type(box(), "gpt-6-luna", "Enter");
      expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/Not a Claude model/);
      expect(sent.slice(before).filter((cmd) => cmd.type === "settings.set")).toEqual([]);
      // A full id is saved and the box closes, and the saved value is the list's selection.
      await type(box(), "claude-haiku-5-5", "Enter");
      expect(sent.at(-1)).toMatchObject({ type: "settings.set", change: { key: "subagentModel", value: "claude-haiku-5-5" } });
      expect(host.querySelector('input[type="text"]')).toBeNull();
      expect(select(host, "Claude workers model").value).toBe("claude-haiku-5-5");
      // Escape closes the box without saving.
      const count = sent.length;
      await choose(select(host, "Claude workers model"), "__custom__");
      await type(box(), "claude-opus-5-5", "Escape");
      expect(host.querySelector('input[type="text"]')).toBeNull();
      expect(sent.length).toBe(count);
      // The component editor's model takes one too.
      await choose(select(host, "Component editor's model"), "__custom__");
      await type(host.querySelector<HTMLInputElement>('input[aria-label="Component editor\'s model: custom model id"]')!, "claude-opus-5-5", "Enter");
      expect(sent.at(-1)).toMatchObject({ change: { key: "componentEditorModel", value: "claude-opus-5-5" } });
      // The report writer beside it: Antigravity on Gemini 4 Neon Low until changed (user decision 2026-12-16); a new
      // engine starts on that engine's defaults, and back on Antigravity it is Neon Low again.
      expect(select(host, "Report writer's engine").value).toBe("agy");
      expect(select(host, "Report writer's model").value).toBe("gemini-4-neon-low");
      // Neon Low runs Low: its effort shows Low, greyed out.
      expect(select(host, "Report writer's effort").disabled).toBe(true);
      expect(select(host, "Report writer's effort").value).toBe("low");
      await choose(select(host, "Report writer's engine"), "claude");
      expect(select(host, "Report writer's effort").disabled).toBe(false);
      expect(sent.at(-1)).toMatchObject({ change: { key: "reportWriter", value: { engine: "claude", model: null, effort: null } } });
      await choose(select(host, "Report writer's model"), "opus");
      expect(sent.at(-1)).toMatchObject({ change: { key: "reportWriter", value: { engine: "claude", model: "opus", effort: null } } });
      await choose(select(host, "Report writer's engine"), "codex");
      expect(sent.at(-1)).toMatchObject({ change: { key: "reportWriter", value: { engine: "codex", model: null, effort: null } } });
      await choose(select(host, "Report writer's engine"), "agy");
      expect(sent.at(-1)).toMatchObject({ change: { key: "reportWriter", value: { engine: "agy", model: "gemini-4-neon-low", effort: null } } });
      expect(select(host, "Report writer's model").value).toBe("gemini-4-neon-low");
      // The guide and hints name no model version.
      expect(host.textContent).not.toMatch(/Opus 5\.5|opus\[1m\]/);
    } finally { await done(); }
  });

  it("Models & workers: the custom box saves on leaving only a valid id, Esc closes only the box, Enter during composition saves nothing, the head takes one too", async () => {
    const sent: any[] = [];
    let closed = 0;
    const { host, done } = await render(createElement(SettingsSheet, { client: fakeClient({}, sent), settings: null, bot: null, plugins: null, initialSection: "models", onClose() { closed++; } }));
    try {
      const saved = () => sent.filter((cmd) => cmd.type === "settings.set");
      const label = "Claude workers model";
      // Leaving the box with a valid id saves it; with one that is not Claude's saves nothing and says why.
      await choose(select(host, label), "__custom__");
      await typeInto(box(host, label)!, "claude-opus-5-5[1m]");
      await leave(box(host, label)!);
      expect(saved().at(-1)).toMatchObject({ change: { key: "subagentModel", value: "claude-opus-5-5[1m]" } });
      expect(box(host, label)).toBeNull();
      const count = saved().length;
      await choose(select(host, label), "__custom__");
      await typeInto(box(host, label)!, "gpt-6-luna");
      await leave(box(host, label)!);
      expect(saved().length).toBe(count);
      expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/Not a Claude model/);
      // Enter while an input method is composing is not a save; the same Enter afterwards is.
      await typeInto(box(host, label)!, "claude-haiku-5-5");
      await press(box(host, label)!, "Enter", { isComposing: true });
      expect(saved().length).toBe(count);
      expect(box(host, label)).not.toBeNull();
      await press(box(host, label)!, "Enter");
      expect(saved().at(-1)).toMatchObject({ change: { key: "subagentModel", value: "claude-haiku-5-5" } });
      // Esc in the box closes the box and does not reach Settings' own Esc (which closes the sheet).
      await choose(select(host, label), "__custom__");
      await press(box(host, label)!, "Escape");
      expect(box(host, label)).toBeNull();
      expect(closed).toBe(0);
      await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
      expect(closed).toBe(1);
      // The head's model takes a custom id, saved as the app default for Claude.
      await choose(select(host, "Claude head model"), "__custom__");
      await typeInto(box(host, "Claude head model")!, "claude-fable-5-2");
      await press(box(host, "Claude head model")!, "Enter");
      expect(saved().at(-1)).toMatchObject({ change: { key: "defaultEngineModel", value: { engine: "claude", model: "claude-fable-5-2" } } });
    } finally { await done(); }
  });

  it("claudeHint: a family has its own line, any other id (even a name on Object's prototype) is named as it is", () => {
    expect(claudeHint("opus")).toBe("Claude Opus · strongest, highest cost");
    expect(claudeHint("claude-fable-5-2")).toContain("claude-fable-5-2");
    for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) expect(claudeHint(name)).toBe(`${name} · a specific Claude model, as named`);
  });

  it("Models & workers: following config.toml shows what it says, read-only, instead of the workers' choices", async () => {
    const sent: any[] = [];
    const file = { model: "gpt-6-sol", effort: "high" as const, fast: true };
    const { host, done } = await render(createElement(SettingsSheet, { client: fakeClient({ codexWorkersFollow: true }, sent, undefined, { codexConfigFile: file }), settings: null, bot: null, plugins: null, initialSection: "models", onClose() {} }));
    try {
      await tab(host, "Codex");
      expect(host.querySelector('select[aria-label="Codex workers model"]')).toBeNull();
      expect(host.querySelector('[aria-label="Codex workers effort"]')).toBeNull();
      expect([...host.querySelectorAll('[aria-label="From config.toml"]')].map((cell) => cell.textContent)).toEqual(["gpt-6-sol", "High", "Fast"]);
      await act(async () => host.querySelector<HTMLInputElement>('input[aria-label="Follow ~/.codex/config.toml"]')!.click());
      expect(sent.at(-1)).toMatchObject({ change: { key: "codexWorkersFollow", value: false } });
      expect(host.querySelector('select[aria-label="Codex workers model"]')).not.toBeNull();
    } finally { await done(); }
  });

  it("reopens one independent worker choice per coordinating engine", async () => {
    const client = fakeClient({}, []);
    const open = () => render(createElement(SettingsSheet, { client, settings: null, bot: null, plugins: null, initialSection: "models", onClose() {} }));
    const pages = [
      ["Antigravity", "codex", "gpt-6-sol", "High"],
      ["Claude", "codex", "gpt-6-luna", "Low"],
      ["Codex", "claude", "sonnet", "Medium"],
    ] as const;
    const first = await open();
    try {
      for (const [head, provider, model, effort] of pages) {
        await tab(first.host, head);
        const providerSelect = select(first.host, "Worker provider");
        expect(providerSelect.value).toBe(head === "Antigravity" ? "agy" : head.toLowerCase());
        await choose(providerSelect, provider);
        expect(first.host.querySelectorAll('select[aria-label*="worker" i][aria-label*="model" i]')).toHaveLength(1);
        await choose(select(first.host, "Worker model"), model);
        await pick(first.host, "Worker effort", effort);
      }
    } finally { await first.done(); }
    const reopened = await open();
    try {
      for (const [head, provider, model, effort] of pages) {
        await tab(reopened.host, head);
        expect(select(reopened.host, "Worker provider").value).toBe(provider);
        expect(select(reopened.host, "Worker model").value).toBe(model);
        expect(radios(reopened.host, "Worker effort").find(r => r.getAttribute("aria-checked") === "true")?.textContent).toBe(effort);
      }
    } finally { await reopened.done(); }
  });

  it("drops effort unsupported by the newly selected worker model", async () => {
    const sent: any[] = [];
    const base = fakeClient({}, sent);
    const client = { request: (cmd: any) => cmd.type === "engine.models"
      ? track(Promise.resolve({ status: "ready", source: "test", message: "", models: [
        { id: "gpt-a", name: "Model A", isDefault: false, efforts: ["high"] },
        { id: "gpt-b", name: "Model B", isDefault: false, efforts: [] },
      ] })) : base.request(cmd) } as unknown as Client;
    const { host, done } = await render(createElement(SettingsSheet, { client, settings: null, bot: { id: "main" } as BotView, plugins: null, initialSection: "models", onClose() {} }));
    try {
      await choose(select(host, "Worker provider"), "codex");
      await choose(select(host, "Worker model"), "gpt-a");
      expect(radios(host, "Worker effort").map(option => option.textContent)).toEqual(["Default", "High"]);
      await pick(host, "Worker effort", "High");
      await choose(select(host, "Worker model"), "gpt-b");
      expect(sent.at(-1)).toMatchObject({ change: { value: { coordinator: "claude", route: { engine: "codex", model: "gpt-b", effort: null } } } });
      // A model that takes no effort keeps the control, greyed out, with the reason (it used to vanish).
      expect(radios(host, "Worker effort").map(option => [option.textContent, option.disabled])).toEqual([["Default", true]]);
      expect(host.querySelector('[role="radiogroup"][aria-label="Worker effort"]')!.getAttribute("title")).toBe("This model has no effort setting; the engine ignores it.");
    } finally { await done(); }
  });

  it("Models & workers: Antigravity's workers have their own model and effort (Antigravity's levels only)", async () => {
    const sent: any[] = [];
    const { host, done } = await render(createElement(SettingsSheet, { client: fakeClient({}, sent), settings: null, bot: null, plugins: null, initialSection: "models", onClose() {} }));
    try {
      await tab(host, "Antigravity");
      expect(host.textContent).toContain("Workers: Preview");
      expect(radios(host, "Antigravity workers effort").map((radio) => radio.textContent)).toEqual(["Same", "Low", "Medium", "High", "Extra high"]);
      await pick(host, "Antigravity workers effort", "Low");
      expect(sent.at(-1)).toMatchObject({ type: "settings.set", change: { key: "agyWorkerEffort", value: "low" } });
      await pick(host, "Antigravity workers effort", "Same");
      expect(sent.at(-1)).toMatchObject({ type: "settings.set", change: { key: "agyWorkerEffort", value: null } });
      expect(select(host, "Antigravity workers model").options[0].textContent).toBe("Same as head");
    } finally { await done(); }
  });

  it("Models & workers: the summary model is picked from every engine's models, grouped by engine", async () => {
    const sent: any[] = [];
    const client = fakeClient({}, sent);
    const sheet = (values: SettingValues | null = {}) => createElement(SettingsSheet, { client, settings: null, bot: null, plugins: values ? plugins(values) : null, initialSection: "models", onClose() {} });
    const { host, done, rerender } = await render(sheet());
    try {
      const summary = select(host, "Summary model");
      expect(options(summary)).toEqual(["claude:haiku", "claude:sonnet", "claude:opus", "codex:gpt-6-luna", "codex:gpt-6-sol", "claude:__custom__"]);
      expect(summary.value).toBe("codex:gpt-6-luna");
      expect([...summary.querySelectorAll("optgroup")].map((group) => group.label)).toEqual(["Claude", "Codex"]);
      await choose(summary, "codex:gpt-6-sol");
      expect(sent.slice(-2)).toMatchObject([
        { type: "plugins.setting", name: "botling.catchup", key: "botling.catchup.model", value: "gpt-6-sol" },
        { type: "plugins.setting", name: "botling.catchup", key: "botling.catchup.engine", value: "codex" },
      ]);
      await choose(select(host, "Summary model"), "claude:sonnet");
      expect(sent.slice(-2)).toMatchObject([{ key: "botling.catchup.model", value: "sonnet" }, { key: "botling.catchup.engine", value: "claude" }]);
      // Any Claude id can be typed in: it is kept as the summary model of the Claude engine.
      await choose(select(host, "Summary model"), "claude:__custom__");
      await typeInto(box(host, "Summary model")!, "claude-haiku-5-5");
      await press(box(host, "Summary model")!, "Enter");
      expect(sent.slice(-2)).toMatchObject([{ key: "botling.catchup.model", value: "claude-haiku-5-5" }, { key: "botling.catchup.engine", value: "claude" }]);
      expect(box(host, "Summary model")).toBeNull();
      await choose(select(host, "Summary model"), "claude:__custom__");
      const before = sent.length;
      await typeInto(box(host, "Summary model")!, "gpt-6-luna");
      await press(box(host, "Summary model")!, "Enter");
      expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/Not a Claude model/);
      expect(sent.length).toBe(before);
      await press(box(host, "Summary model")!, "Escape");
      // What the plugin keeps comes back in its view.
      await rerender(sheet({ "botling.catchup.model": "sonnet", "botling.catchup.engine": "claude" }));
      expect(select(host, "Summary model").value).toBe("claude:sonnet");
      // Off, the plugin's settings are not drawn.
      await rerender(sheet(null));
      expect(host.querySelector('select[aria-label="Summary model"]')).toBeNull();
    } finally { await done(); }
  });

  it("Models & workers: with a bot to ask, Antigravity's models are listed for summaries but disabled, with the reason", async () => {
    const sent: any[] = [];
    const bot = { id: "11111111-1111-4111-8111-111111111111", heads: ["claude", "codex", "agy"] } as unknown as BotView;
    const { host, done } = await render(createElement(SettingsSheet, { client: fakeClient({}, sent), settings: null, bot, plugins: plugins(), initialSection: "models", onClose() {} }));
    try {
      const summary = select(host, "Summary model");
      const agy = [...summary.options].filter((option) => option.value.startsWith("agy:"));
      expect(agy.length).toBeGreaterThan(0);
      expect(agy.every((option) => option.disabled)).toBe(true);
      expect([...summary.querySelectorAll("optgroup")].map((group) => group.label)).toEqual(["Claude", "Codex", "Antigravity (not available for summaries)"]);
      expect(host.textContent).toContain("Antigravity models can't write summaries");
    } finally { await done(); }
  });

  it("Chat & reports: summary settings follow the installed plugin status", async () => {
    const sent: any[] = [];
    const client = fakeClient({}, sent);
    const sheet = (view: PluginsView | null) => createElement(SettingsSheet, { client, settings: null, bot: null, plugins: view, initialSection: "chat", onClose() {} });
    const { host, done, rerender } = await render(sheet(plugins()));
    try {
      await act(async () => host.querySelector<HTMLInputElement>('input[aria-label="Summarize between your messages"]')!.click());
      expect(sent.at(-1)).toMatchObject({ type: "plugins.setting", key: "botling.catchup.interval", value: true });
      expect(select(host, "Publish as")).toBeDefined();
      await rerender(sheet(plugins({}, false)));
      expect(host.querySelector('input[aria-label="Summarize between your messages"]')).toBeNull();
      expect(host.textContent).toContain("Turn on the Chat summaries plugin");
      const absent = { ...plugins(), plugins: [] };
      await rerender(sheet(absent));
      expect(host.textContent).toContain("Not installed on this machine");
      expect(host.textContent).not.toContain("Turn on the Chat summaries plugin");
      const listed = plugins();
      listed.plugins[0]!.grant = "none";
      await rerender(sheet(listed));
      expect(host.textContent).toContain("Not installed on this machine");
      listed.plugins[0]!.builtIn = true;
      await rerender(sheet(listed));
      expect(host.querySelector('input[aria-label="Summarize between your messages"]')).not.toBeNull();
      listed.plugins[0]!.builtIn = false;
      listed.plugins[0]!.grant = "read";
      listed.plugins[0]!.failure = "Failed to load";
      await rerender(sheet(listed));
      expect(host.textContent).toContain("The plugin could not load.");
      await rerender(sheet({ ...absent, broken: [{ folder: "botling.catchup", problems: ["Invalid manifest"] }] }));
      expect(host.textContent).toContain("The plugin could not load.");
      await rerender(sheet(null));
      expect(headings(host)).not.toContain("Chat summaries");
      expect(host.querySelector('input[aria-label="Summarize between your messages"]')).toBeNull();
    } finally { await done(); }
  });

  it("probe (review of 2026-11-22): 'Summarize unread messages' is off unless it was turned on (no value reads as off)", async () => {
    const sent: any[] = [];
    const client = fakeClient({}, sent);
    const sheet = (value: boolean | null) => createElement(SettingsSheet, { client, settings: null, bot: null, plugins: plugins({ "botling.catchup.unread": value }), initialSection: "chat", onClose() {} });
    const { host, done, rerender } = await render(sheet(null));
    try {
      const box = () => host.querySelector<HTMLInputElement>('input[aria-label="Summarize unread messages"]')!;
      expect(box().checked).toBe(false);
      await rerender(sheet(true));
      expect(box().checked).toBe(true);
      await rerender(sheet(false));
      expect(box().checked).toBe(false);
    } finally { await done(); }
  });

  it("a bot's own head and workers' model and effort, per engine", async () => {
    const sent: any[] = [];
    const bot = { id: "main", name: "Main bot", heads: ["claude", "codex"], phase: "asleep" } as unknown as BotView;
    const view: BotSettingsView = { botId: "main", engines: ["claude", "codex"], model: null, effort: "high", subagentModel: null, codexModel: "gpt-5-old" };
    const { host, done } = await render(createElement(BotSettings, { client: fakeClient({}, sent, view), bot }));
    try {
      expect(host.querySelectorAll(".segmented")).toHaveLength(0);
      expect(headings(host)).toEqual(["Engines in this bot", "Primary engine", "Claude", "Codex", "Permissions"]);
      const where = (label: string) => select(host, label).closest("section")?.getAttribute("aria-label");
      expect(where("Claude head model")).toBe("Claude");
      expect(where("Claude workers' model")).toBe("Claude");
      expect(where("Codex head model")).toBe("Codex");
      expect(where("Codex workers' model")).toBe("Codex");
      expect(where("Claude head effort")).toBe("Claude");
      expect(where("Codex head effort")).toBe("Codex");
      expect(options(select(host, "Codex head effort"))).toEqual(["", "low", "medium", "high", "xhigh"]);
      expect(options(select(host, "Claude head model"))).toEqual(["", "haiku", "sonnet", "opus", "__custom__"]);
      // The old single effort shows for each engine that has none of its own.
      expect(select(host, "Claude head effort").value).toBe("high");
      expect(select(host, "Codex head effort").value).toBe("high");
      expect(options(select(host, "Claude workers' model"))).toEqual(["", "haiku", "sonnet", "opus", "__custom__"]);
      // A bot's own models take any Claude id too, a [1m] suffix included; one that is not Claude's is refused.
      await choose(select(host, "Claude head model"), "__custom__");
      await typeInto(box(host, "Claude head model")!, "claude-fable-5-2");
      await press(box(host, "Claude head model")!, "Enter");
      expect(sent.at(-1)).toEqual({ type: "bot.configure", botId: "main", model: "claude-fable-5-2" });
      await choose(select(host, "Claude workers' model"), "__custom__");
      await typeInto(box(host, "Claude workers' model")!, "opus[1m]");
      await press(box(host, "Claude workers' model")!, "Enter");
      expect(sent.at(-1)).toEqual({ type: "bot.configure", botId: "main", subagentModel: "opus[1m]" });
      await choose(select(host, "Claude head model"), "__custom__");
      const asked = sent.length;
      await typeInto(box(host, "Claude head model")!, "gpt-6-luna");
      await press(box(host, "Claude head model")!, "Enter");
      expect(sent.length).toBe(asked);
      expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/Not a Claude model/);
      await press(box(host, "Claude head model")!, "Escape");
      expect(options(select(host, "Codex head model"))).toEqual(["", "gpt-5-old", "gpt-6-luna", "gpt-6-sol"]);
      await choose(select(host, "Claude head model"), "opus");
      expect(sent.at(-1)).toMatchObject({ type: "bot.configure", model: "opus" });
      await choose(select(host, "Claude workers' model"), "sonnet");
      expect(sent.at(-1)).toEqual({ type: "bot.configure", botId: "main", subagentModel: "sonnet" });
      await choose(select(host, "Claude workers' model"), "");
      expect(sent.at(-1)).toEqual({ type: "bot.configure", botId: "main", subagentModel: null });
      await choose(select(host, "Codex head model"), "gpt-6-sol");
      expect(sent.at(-1)).toEqual({ type: "bot.configure", botId: "main", codexModel: "gpt-6-sol" });
      await choose(select(host, "Codex head model"), "");
      expect(sent.at(-1)).toEqual({ type: "bot.configure", botId: "main", codexModel: null });
      await choose(select(host, "Codex head effort"), "");
      expect(sent.at(-1)).toEqual({ type: "bot.configure", botId: "main", efforts: { codex: null } });
      await choose(select(host, "Claude head effort"), "max");
      expect(sent.at(-1)).toEqual({ type: "bot.configure", botId: "main", efforts: { claude: "max" } });
      expect(options(select(host, "Claude workers' effort"))).toEqual(["", "low", "medium", "high", "xhigh", "max"]);
      await choose(select(host, "Claude workers' effort"), "xhigh");
      expect(sent.at(-1)).toEqual({ type: "bot.configure", botId: "main", subagentEffort: "xhigh" });
      await choose(select(host, "Claude workers' effort"), "");
      expect(sent.at(-1)).toEqual({ type: "bot.configure", botId: "main", subagentEffort: null });
      // The Codex workers' own choice, as one value.
      await choose(select(host, "Codex workers' model"), "gpt-6-luna");
      expect(sent.at(-1)).toEqual({ type: "bot.configure", botId: "main", codexWorkers: { model: "gpt-6-luna", effort: null, fast: null } });
      await choose(select(host, "Codex workers' fast mode"), "fast");
      expect(sent.at(-1)).toEqual({ type: "bot.configure", botId: "main", codexWorkers: { model: "gpt-6-luna", effort: null, fast: true } });
    } finally { await done(); }
  });

  it("a bot's Antigravity workers' model and effort (Preview)", async () => {
    const sent: any[] = [];
    const bot = { id: "main", name: "Main bot", heads: ["agy"], phase: "asleep" } as BotView;
    const view: BotSettingsView = { botId: "main", engines: ["agy"], model: null, effort: null, subagentModel: null, codexModel: null, agyModel: null };
    const { host, done } = await render(createElement(BotSettings, { client: fakeClient({ agyWorkerEffortDefault: "high" }, sent, view), bot }));
    try {
      const section = host.querySelector('section[aria-label="Antigravity"]')!;
      expect(section.textContent).toContain("Workers: Preview");
      expect(options(select(host, "Antigravity workers' effort"))).toEqual(["", "low", "medium", "high", "xhigh"]);
      // The app gives workers High; this bot has none, so it is its own choice against that default.
      expect(select(host, "Antigravity workers' effort").closest(".settings-row")!.textContent).toContain("Own · app default: High");
      await choose(select(host, "Antigravity workers' effort"), "low");
      expect(sent.at(-1)).toEqual({ type: "bot.configure", botId: "main", agyWorkerEffort: "low" });
      await choose(select(host, "Antigravity workers' model"), "gpt-6-sol");
      expect(sent.at(-1)).toEqual({ type: "bot.configure", botId: "main", agyWorkerModel: "gpt-6-sol" });
      await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Antigravity: use app defaults"]')!.click());
      expect(sent.at(-1)).toMatchObject({ type: "bot.configure", botId: "main", agyModel: null, agyWorkerModel: null, agyWorkerEffort: "high", efforts: { agy: null } });
    } finally { await done(); }
  });

  // ACP 1.5 reports each model's thought_level levels; Orchestrator models have none (the protocol skips an effort sent to them).
  const AGY_MODELS = [
    { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)", isDefault: true, efforts: ["low", "medium", "high", "xhigh"] },
    { id: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)", isDefault: false, efforts: ["low", "medium", "high", "xhigh"] },
    // A model with no level in its id (an ACP 1.4-style base id): its effort is set beside it.
    { id: "gemini-4-carbon", name: "Gemini 4 Carbon", isDefault: false, efforts: ["low", "medium", "high"] },
    { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", isDefault: false, efforts: [] },
  ];
  const NO_EFFORT = "This model has no effort setting; the engine ignores it.";
  const IN_MODEL = (level: string) => `This model sets its own effort (${level}); choose another model to change it.`;

  it("a bot's Antigravity effort follows its model: only that model's levels, greyed out with the reason on Orchestrator", async () => {
    const sent: any[] = [];
    const bot = { id: "main", name: "Main bot", heads: ["agy"], phase: "asleep" } as BotView;
    const view: BotSettingsView = { botId: "main", engines: ["agy"], model: null, effort: null, subagentModel: null, codexModel: null, agyModel: "gemini-pro-orchestrator-neon", agyWorkerModel: "gemini-4-carbon" };
    const { host, done } = await render(createElement(BotSettings, { client: fakeClient({}, sent, view, {}, undefined, AGY_MODELS), bot }));
    try {
      const head = select(host, "Antigravity head effort");
      expect(head.disabled).toBe(true);
      expect(head.title).toBe(NO_EFFORT);
      const workers = select(host, "Antigravity workers' effort");
      expect(workers.disabled).toBe(false);
      expect(workers.title).toBe("");
      expect(options(workers)).toEqual(["", "low", "medium", "high"]);
      // A model whose id names its level (Neon High = Neon at thought_level high) runs at that level: the control shows
      // it, greyed out, so the effort beside it cannot disagree.
      await choose(select(host, "Antigravity head model"), "gemini-4-neon-high");
      expect(select(host, "Antigravity head effort").disabled).toBe(true);
      expect(select(host, "Antigravity head effort").value).toBe("high");
      expect(select(host, "Antigravity head effort").title).toBe(IN_MODEL("high"));
      // Back on a model that takes effort, the head's control is live again with that model's levels.
      await choose(select(host, "Antigravity head model"), "gemini-4-carbon");
      expect(select(host, "Antigravity head effort").disabled).toBe(false);
      expect(options(select(host, "Antigravity head effort"))).toEqual(["", "low", "medium", "high"]);
    } finally { await done(); }
  });

  it("the composer's shared effort: a head whose model takes none leaves the other heads' levels, and only an all-none bot is off", () => {
    const ready = (models: typeof AGY_MODELS) => ({ status: "ready", message: "", models });
    const catalogs = {
      claude: ready([{ id: "default", name: "Default", isDefault: true, efforts: ["low", "medium", "high", "xhigh", "max"] }]),
      codex: ready([{ id: "gpt-6-luna", name: "GPT-6 Luna", isDefault: true, efforts: ["low", "medium", "high", "xhigh"] }]),
      agy: ready(AGY_MODELS),
    };
    const bot = (engines: ("claude" | "codex" | "agy")[], agyModel: string | null) => ({ botId: "b", engines, model: null, codexModel: null, agyModel, effort: null });
    // Claude with an Orchestrator Antigravity head: Claude keeps all of its levels (Antigravity skips the value).
    expect(supportedEfforts(bot(["claude", "agy"], "gemini-pro-orchestrator-neon"), catalogs)).toEqual([null, "low", "medium", "high", "xhigh", "max"]);
    expect(effortIgnored(bot(["claude", "agy"], "gemini-pro-orchestrator-neon"), catalogs)).toBe(false);
    expect(supportedEfforts(bot(["codex", "agy"], "gemini-pro-orchestrator-neon"), catalogs)).toEqual([null, "low", "medium", "high", "xhigh", "max"]);
    // A model that takes effort still narrows the shared levels; an unreported one (ACP 1.4) offers low–high as before.
    expect(supportedEfforts(bot(["claude", "agy"], "gemini-4-carbon"), catalogs)).toEqual([null, "low", "medium", "high"]);
    expect(supportedEfforts(bot(["claude", "agy"], null), { claude: catalogs.claude })).toEqual([null, "low", "medium", "high"]);
    // Every head on a model without effort: nothing to choose, and the slider says why.
    expect(supportedEfforts(bot(["agy"], "gemini-pro-orchestrator-neon"), catalogs)).toEqual([null]);
    expect(effortIgnored(bot(["agy"], "gemini-pro-orchestrator-neon"), catalogs)).toBe(true);
  });

  it("Models & workers: an Antigravity Orchestrator model greys out the head, workers and routed worker effort, with the reason", async () => {
    const sent: any[] = [];
    const bot = { id: "11111111-1111-4111-8111-111111111111", heads: ["agy"] } as BotView;
    const { host, done } = await render(createElement(SettingsSheet, { client: fakeClient({}, sent, undefined, {}, undefined, AGY_MODELS), settings: null, bot, plugins: null, initialSection: "models", onClose() {} }));
    try {
      await tab(host, "Antigravity");
      expect(radios(host, "Antigravity head effort").every((radio) => !radio.disabled)).toBe(true);
      await choose(select(host, "Antigravity head model"), "gemini-pro-orchestrator-neon");
      for (const label of ["Antigravity head effort", "Antigravity workers effort"]) {
        expect(radios(host, label).every((radio) => radio.disabled)).toBe(true);
        expect(host.querySelector(`[role="radiogroup"][aria-label="${label}"]`)!.getAttribute("title")).toBe(NO_EFFORT);
      }
      // The workers' own model decides theirs: Carbon takes low–high.
      await choose(select(host, "Antigravity workers model"), "gemini-4-carbon");
      expect(radios(host, "Antigravity workers effort").map((radio) => [radio.textContent, radio.disabled])).toEqual([["Same", false], ["Low", false], ["Medium", false], ["High", false]]);
      // The head on Neon High: its effort is High, greyed out; workers on their own Carbon stay live.
      await choose(select(host, "Antigravity head model"), "gemini-4-neon-high");
      expect(radios(host, "Antigravity head effort").map((radio) => [radio.textContent, radio.disabled, radio.getAttribute("aria-checked")]))
        .toEqual([["Default", true, "false"], ["Low", true, "false"], ["Medium", true, "false"], ["High", true, "true"], ["Extra high", true, "false"]]);
      expect(host.querySelector('[role="radiogroup"][aria-label="Antigravity head effort"]')!.getAttribute("title")).toBe(IN_MODEL("high"));
      expect(radios(host, "Antigravity workers effort").every((radio) => !radio.disabled)).toBe(true);
      // A worker route to Neon Low runs Low whatever effort it saved.
      await tab(host, "Claude");
      await choose(select(host, "Worker provider"), "agy");
      await choose(select(host, "Worker model"), "gemini-4-neon-low");
      expect(radios(host, "Worker effort").every((radio) => radio.disabled)).toBe(true);
      expect(radios(host, "Worker effort").find((radio) => radio.getAttribute("aria-checked") === "true")?.textContent).toBe("Low");
      // A worker route to an Orchestrator model keeps its effort control, disabled (it used to vanish without a word).
      await choose(select(host, "Worker model"), "gemini-pro-orchestrator-neon");
      expect(radios(host, "Worker effort").every((radio) => radio.disabled)).toBe(true);
      expect(host.querySelector('[role="radiogroup"][aria-label="Worker effort"]')!.getAttribute("title")).toBe(NO_EFFORT);
    } finally { await done(); }
  });

  it.each(["claude", "codex"] as const)("a %s-only bot shows its own settings and can enable the other engine", async (engine) => {
    const other = engine === "claude" ? "codex" : "claude";
    const name = (value: string) => value === "claude" ? "Claude" : "Codex";
    const sent: any[] = [];
    const bot = { id: "main", name: "Main bot", heads: [engine], phase: "asleep" } as unknown as BotView;
    const view: BotSettingsView = { botId: "main", engines: [engine], model: "opus", effort: "medium", subagentModel: null, codexModel: null };
    const { host, done } = await render(createElement(BotSettings, { client: fakeClient({}, sent, view), bot }));
    try {
      expect(headings(host)).toEqual(["Engines in this bot", name(engine), "Permissions"]);
      const active = host.querySelector<HTMLInputElement>(`input[aria-label="${name(engine)}"]`)!;
      const inactive = host.querySelector<HTMLInputElement>(`input[aria-label="${name(other)}"]`)!;
      expect(active.checked).toBe(true);
      expect(active.disabled).toBe(true);
      expect(inactive.checked).toBe(false);
      expect(inactive.disabled).toBe(false);
      await choose(select(host, `${name(engine)} head effort`), "high");
      expect(sent.at(-1)).toEqual({ type: "bot.configure", botId: "main", efforts: { [engine]: "high" } });
      await act(async () => inactive.click());
      expect(sent).toContainEqual({ type: "heads.set", botId: "main", engines: [engine, other] });
      expect(host.querySelector('section[aria-label="Claude"]')).not.toBeNull();
      expect(host.querySelector('section[aria-label="Codex"]')).not.toBeNull();
    } finally { await done(); }
  });

  it.each(["asleep", "switching"] as const)("dual-engine toggles retain their guards while %s", async (phase) => {
    const sent: any[] = [];
    const bot = { id: "main", name: "Main bot", heads: ["claude", "codex"], phase } as unknown as BotView;
    const view: BotSettingsView = { botId: "main", engines: ["claude", "codex"], model: null, effort: null, subagentModel: null, codexModel: null };
    const { host, done } = await render(createElement(BotSettings, { client: fakeClient({}, sent, view), bot }));
    try {
      const claude = host.querySelector<HTMLInputElement>('input[aria-label="Claude"]')!;
      const codex = host.querySelector<HTMLInputElement>('input[aria-label="Codex"]')!;
      expect(claude.disabled).toBe(phase === "switching");
      expect(codex.disabled).toBe(phase === "switching");
      await act(async () => claude.click());
      if (phase === "switching") {
        expect(sent.filter((cmd) => cmd.type === "heads.set")).toEqual([]);
      } else {
        expect(sent).toContainEqual({ type: "heads.set", botId: "main", engines: ["codex"] });
        expect(host.querySelector('section[aria-label="Claude"]')).toBeNull();
        expect(host.querySelector('section[aria-label="Codex"]')).not.toBeNull();
      }
    } finally { await done(); }
  });
});
