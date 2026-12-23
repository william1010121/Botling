// @vitest-environment jsdom
// Views drawn from what the window already has while the core's answer is on its way (last-answer.ts, store.openWorker,
// the chat's kept chart documents). Each shortcut leaves something out, and these change exactly that: kept content is
// not acted on, an older answer does not take a change's place, and a worker left meanwhile does not come back.
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { htmlRenderCard, keptLimit, setHtmlRenderCard } from "../../../Web/src/html-render-card";
import type { BotView, PluginStoreView, ResultOf, SubagentView } from "../../src/contract";
import { HTML_RENDER_COMPONENT, HTML_RENDER_INFO } from "../../src/contract/html-render";
import { settingsView } from "../../src/core/settings";
import { BotSettings } from "../../src/renderer/BotPanelSettings";
import { PluginsPanel } from "../../src/renderer/Plugins";
import { SkillsSettings } from "../../src/renderer/SkillsSettings";
import { skillsWords } from "../../src/renderer/skills-text";
import { useLastAnswer, type LastAnswer } from "../../src/renderer/last-answer";
import { WorkspaceStore } from "../../src/renderer/store";
import { fake, fakeClient, foreign, setReactActEnvironment } from "../helpers/typed-fakes";

type Req = { type: string } & Record<string, unknown>;

/** Every request waits until the test answers or refuses it. */
function held() {
  const waiting: { cmd: Req; resolve: (value: unknown) => void; reject: (failure: unknown) => void }[] = [];
  const client = fakeClient((cmd) => new Promise((resolve, reject) => { waiting.push({ cmd, resolve, reject }); }));
  /** Every waiting request of that type (a view may ask twice, and one already closed may still be waiting). */
  const settle = async (type: string, value: unknown, failed = false) => {
    const found = waiting.filter((one) => one.cmd.type === type);
    expect(found.length, `a waiting ${type}`).toBeGreaterThan(0);
    for (const one of found) waiting.splice(waiting.indexOf(one), 1);
    await act(async () => { for (const one of found) { if (failed) one.reject(value); else one.resolve(value); } });
  };
  return { client, answer: (type: string, value: unknown) => settle(type, value), refuse: (type: string, words: string) => settle(type, new Error(words), true) };
}

async function mount(component: unknown, props: Record<string, unknown>) {
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  setReactActEnvironment(true);
  await act(async () => root.render(createElement(component as ComponentType<Record<string, unknown>>, props)));
  return { el, done: async () => { await act(async () => root.unmount()); el.remove(); setReactActEnvironment(false); } };
}

afterEach(() => { document.body.replaceChildren(); });

const bot = fake<BotView>({ id: "math", name: "Math", role: "main", heads: ["claude"], phase: "awake", working: false, approvals: 0, unread: 0, avatar: "star", subagentRows: [] });
const botView = (engines: string[]) => ({ botId: "math", engines, primary: null, primaryEffective: "claude", model: null, effort: null, efforts: {}, subagentModel: null,
  subagentEffort: null, codexModel: null, agyModel: null, codexWorkers: null, agyWorkerModel: null, agyWorkerEffort: null });
const skillsView = (shared: boolean) => ({
  skills: [{ name: "colab-ops", source: shared ? "common" : "user", where: "~/.claude/skills", description: "Colab", category: "cloud" }],
  common: shared ? ["colab-ops"] : [], bots: [{ id: "math", name: "Math", special: [], running: false }], max: 8, running: [],
  pending: { add: [], remove: [], whenIdle: false }, lastApplied: null,
});

describe("a bot's panel opened again", () => {
  const props = (client: unknown, onOpen: unknown[] = []) => ({ client, bot, settings: settingsView({}, "en"), onOpenAppSettings: () => onOpen.push(1) });
  const locked = (el: HTMLElement) => el.querySelector<HTMLFieldSetElement>("fieldset.kept-view")!.disabled;
  const head = (el: HTMLElement, name: string) => el.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`);

  it("asks for its parts together, draws the last view at once and waits for the fresh one before a change", async () => {
    const core = held();
    const first = await mount(BotSettings, props(core.client));
    // The skills and the MCP list are asked for before the settings answer.
    await core.answer("skills.view", skillsView(false));
    await core.answer("externalMcp.view", { botId: "math", max: 16, servers: [] });
    await core.answer("bot.settings", botView(["claude", "codex"]));
    expect(head(first.el, "Codex")!.checked).toBe(true);
    expect(locked(first.el)).toBe(false);
    await first.done();

    const second = await mount(BotSettings, props(core.client));
    expect(head(second.el, "Codex")!.checked).toBe(true);
    expect(locked(second.el)).toBe(true);
    expect(second.el.querySelector<HTMLInputElement>(".bot-skills-category input")!.disabled).toBe(true);
    // It changed meanwhile (another window): the fresh answer replaces what was kept, and only then may it be changed.
    await core.answer("bot.settings", botView(["claude"]));
    expect(head(second.el, "Codex")!.checked).toBe(false);
    expect(locked(second.el)).toBe(false);
    await second.done();
  });

  it("keeps the last view when it cannot be read again, says why and stays locked", async () => {
    const core = held();
    const first = await mount(BotSettings, props(core.client));
    await core.answer("bot.settings", botView(["claude", "codex"]));
    await first.done();
    const second = await mount(BotSettings, props(core.client));
    await core.refuse("bot.settings", "the core is away");
    expect(second.el.textContent).toContain("the core is away");
    expect(head(second.el, "Codex")!.checked).toBe(true);
    expect(locked(second.el)).toBe(true);
    await second.done();
  });
});

it("a read sent before a change does not take the change's place", async () => {
  const core = held();
  let seen!: LastAnswer<string>;
  const Probe = () => {
    seen = useLastAnswer(core.client, "probe", () => core.client.request({ type: "skills.view" }), (value: unknown): value is string => typeof value === "string");
    return null;
  };
  const view = await mount(Probe, {});
  await act(async () => seen.drop());
  await act(async () => { seen.take("changed"); });
  await core.answer("skills.view", "older");
  expect(seen.view).toBe("changed");
  await view.done();
  const again = await mount(Probe, {});
  expect(seen.view).toBe("changed");
  expect(seen.fresh).toBe(false);
  await again.done();
});

it("Settings › Skills draws the last list with its switches off until it is read again", async () => {
  const core = held();
  const props = { client: core.client, lang: "en" };
  const shared = (el: HTMLElement) => [...el.querySelectorAll("button")].find((one) => one.textContent?.trim() === skillsWords("en").lib.sharedList)!;
  const first = await mount(SkillsSettings, props);
  await core.answer("skills.view", skillsView(true));
  await first.done();
  const second = await mount(SkillsSettings, props);
  await act(async () => shared(second.el).click());
  const toggle = () => second.el.querySelector<HTMLInputElement>('input[role="switch"]')!;
  expect(toggle().checked).toBe(true);
  expect(toggle().disabled).toBe(true);
  await core.answer("skills.view", skillsView(false));
  expect(toggle().checked).toBe(false);
  expect(toggle().disabled).toBe(false);
  await second.done();
});

it("the plugin store draws the last catalog with Install off until it is read again", async () => {
  const core = held();
  const catalog = foreign<PluginStoreView>({ url: "https://example.invalid/index.json", official: true, fetchedAt: 1, fromCache: false, error: null, offline: false, loading: false,
    appVersion: "3.0.0", updates: 0, entries: [{ name: "coach", title: "Coach", description: null, version: "1.0.0", license: "MIT", permissions: [], parts: ["web"],
      minAppVersion: "2.0.0", size: 1, files: 1, commit: "a".repeat(40), page: "https://example.invalid/coach", state: "available", installedVersion: null, status: null }] });
  const props = { client: core.client, plugins: null, onPanel() {}, onClose() {}, embedded: true, initialTab: "explore" };
  const install = (el: HTMLElement) => el.querySelector<HTMLButtonElement>("button.plugin-store-install");
  const first = await mount(PluginsPanel, props);
  await core.answer("plugins.store", catalog);
  await first.done();
  const second = await mount(PluginsPanel, props);
  expect(install(second.el)!.disabled).toBe(true);
  await core.answer("plugins.store", catalog);
  expect(install(second.el)!.disabled).toBe(false);
  await second.done();
});

describe("opening a worker", () => {
  const row = (id: string) => ({ id, title: `Task ${id}`, status: "stopped" as const, head: "claude" as const, startedAt: 0, endedAt: 1, unsettledAt: null, settled: false, prompt: "Do it" });
  const rows = [row("a"), row("b")];
  const owner = fake<BotView>({ ...bot, id: "p", name: "Project", subagentRows: rows });
  const full = (id: string): SubagentView => ({ id, title: `Task ${id}`, owner: "Project", status: "stopped", type: null, model: null, resumeRun: 3, prompt: "Do it",
    steps: [], result: "Done", startedAt: new Date(0).toISOString(), endedAt: new Date(1).toISOString() });
  async function opened() {
    const store = new WorkspaceStore(async (botId): Promise<ResultOf<"chat.snapshot">> => ({
      epoch: "e", seq: 0, bots: [owner, bot], imported: null, components: {}, plugins: { plugins: [], broken: [], host: { running: false, problem: null }, secretsProblem: null },
      chat: { botId: botId ?? "p", messages: [], running: null, live: [], runs: [], heads: null },
    }));
    await store.select("p");
    let resolve!: (value: { subagent: SubagentView }) => void, reject!: (failure: unknown) => void;
    const open = (id: string) => {
      const done = store.openWorker("p", id, () => new Promise((yes, no) => { resolve = yes; reject = no; }));
      return { done, resolve, reject };
    };
    return { store, open, shown: () => store.getView().subagent };
  }

  it("switches at once from the row, with no run to resume, then fills in", async () => {
    const { open, shown } = await opened();
    const call = open("a");
    expect(shown()).toMatchObject({ id: "a", title: "Task a", status: "stopped", resumeRun: null, result: null });
    call.resolve({ subagent: full("a") });
    await call.done;
    expect(shown()).toEqual(full("a"));
  });

  it("an answer for a worker left meanwhile does not pull the user back", async () => {
    const { store, open, shown } = await opened();
    const back = open("a");
    store.watch(null);
    back.resolve({ subagent: full("a") });
    await back.done;
    expect(shown()).toBeNull();
    const slow = open("a");
    const next = open("b");
    next.resolve({ subagent: full("b") });
    await next.done;
    slow.resolve({ subagent: full("a") });
    await slow.done;
    expect(shown()?.id).toBe("b");
    const away = open("a");
    await store.select("math");
    away.resolve({ subagent: full("a") });
    await away.done;
    expect(shown()).toBeNull();
    expect(store.getView().chat?.botId).toBe("math");
  });

  it("a failed read goes back to the chat when nothing was kept, and keeps what was seen before", async () => {
    const { store, open, shown } = await opened();
    const none = open("a");
    none.reject(new Error("no"));
    await expect(none.done).rejects.toThrow("no");
    expect(shown()).toBeNull();
    const seen = open("a");
    seen.resolve({ subagent: full("a") });
    await seen.done;
    store.watch(null);
    const again = open("a");
    expect(shown()).toMatchObject({ id: "a", result: "Done", resumeRun: null });
    again.reject(new Error("no"));
    await expect(again.done).rejects.toThrow("no");
    expect(shown()).toMatchObject({ id: "a", result: "Done", resumeRun: null });
  });
});

describe("a chart come back to", () => {
  const PAGE = "PCFkb2N0eXBlIGh0bWw+";
  const read = vi.fn(async () => PAGE);
  const draw = async (id: string, draft = false) => {
    const card = htmlRenderCard("bot", "message", { id, title: "Chart", height: 300, ...(draft ? { draft } : {}) });
    document.body.append(card);
    // Skeleton as it is in the very pass that made the card.
    const skeleton = !!card.querySelector(".md-plot-skeleton");
    await vi.waitFor(() => expect(card.querySelector("iframe")).not.toBeNull());
    return { card, skeleton };
  };
  const fresh = () => { read.mockClear(); setHtmlRenderCard(HTML_RENDER_COMPONENT, { ...HTML_RENDER_INFO, sizes: ["4x2"], working: false, hasPrevious: false }, read); };

  it("draws without a skeleton or another read, at the height it had", async () => {
    fresh();
    expect((await draw("one")).skeleton).toBe(true);
    const again = await draw("one");
    expect(again.skeleton).toBe(false);
    expect(again.card.style.minHeight).toBe("300px");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("does not keep a draft", async () => {
    fresh();
    await draw("two", true);
    expect((await draw("two", true)).skeleton).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("keeps a limited number and size, the one used longest ago going first", async () => {
    fresh();
    const before = { ...keptLimit };
    try {
      keptLimit.documents = 2;
      for (const id of ["a", "b", "a", "c"]) await draw(id);
      expect((await draw("a")).skeleton).toBe(false);
      expect((await draw("b")).skeleton).toBe(true);
      keptLimit.characters = PAGE.length - 1;
      await draw("d");
      expect((await draw("d")).skeleton).toBe(true);
    } finally { Object.assign(keptLimit, before); }
  });
});
