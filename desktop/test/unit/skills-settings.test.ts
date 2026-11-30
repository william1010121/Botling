// @vitest-environment jsdom
// Settings → Skills end to end below the window: the commands (wire shape, scope, routes), the core answering them over a real data folder, the page
// and a bot's Skills block with a fake client (a detached jsdom tree: no window, no focus), and what the page decides from a view.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIN_COMMANDS, RENDERER_COMMANDS, SKILL_CATEGORIES, SkillsView, parseInbound, type SkillView } from "../../src/contract";
import { Core } from "../../src/core/server";
import { settingsView } from "../../src/core/settings";
import { MAIN_BOT_ID } from "../../src/core/store/records";
import { COMMAND_SCOPES } from "../../src/protocol/scopes";
import { COMMAND_ROUTES } from "../../src/server/intents/commands";
import { READ_COMMANDS } from "../../src/main-v3/adapter-types";
import { BotSkills } from "../../src/renderer/BotSkills";
import { BotSettings } from "../../src/renderer/BotPanelSettings";
import { SkillsSettings } from "../../src/renderer/SkillsSettings";
import { botChoices, canShare, groupSkills, pendingCounts, runningNames, sharedOn } from "../../src/renderer/skills-model";
import { skillsWords } from "../../src/renderer/skills-text";
import type { Client } from "../../src/renderer/client";
import { tempDir } from "../helpers";

const TYPES = ["skills.view", "skills.setBot", "skills.common", "skills.apply"] as const;
const parse = (cmd: unknown) => parseInbound({ v: 10, id: "a", cmd }).ok;

describe("skills commands", () => {
  it("are renderer-only, admin-scoped, and only skills.view is a read", () => {
    for (const type of TYPES) {
      expect(RENDERER_COMMANDS.has(type)).toBe(true); expect(MAIN_COMMANDS.has(type)).toBe(false);
      expect(COMMAND_SCOPES[type]).toBe("admin");
      expect(COMMAND_ROUTES[type]).toBeTruthy();
    }
    expect(READ_COMMANDS.has("skills.view")).toBe(true);
    for (const type of TYPES.slice(1)) expect(READ_COMMANDS.has(type)).toBe(false);
  });
  it("take only well-formed words", () => {
    expect(parse({ type: "skills.view" })).toBe(true);
    expect(parse({ type: "skills.view", extra: 1 })).toBe(false);
    expect(parse({ type: "skills.setBot", botId: "main", skill: "colab-ops", on: true })).toBe(true);
    expect(parse({ type: "skills.setBot", botId: "main", skill: "../x", on: true })).toBe(false);
    expect(parse({ type: "skills.setBot", botId: "main", skill: "colab-ops" })).toBe(false);
    expect(parse({ type: "skills.common", skill: "colab-ops", op: "undo" })).toBe(true);
    expect(parse({ type: "skills.common", skill: "colab-ops", op: "toggle" })).toBe(false);
    expect(parse({ type: "skills.apply", mode: "now", seen: ["a"] })).toBe(true);
    expect(parse({ type: "skills.apply", mode: "later" })).toBe(false);
    expect(parse({ type: "skills.apply", mode: "now", seen: Array.from({ length: 501 }, (_, i) => `b${i}`) })).toBe(false);
  });
});

describe("the core answers skills commands", () => {
  const saved = { home: process.env.HOME, claude: process.env.CLAUDE_CONFIG_DIR };
  beforeEach(() => { /* each test sets its own home */ });
  afterEach(() => {
    if (saved.home === undefined) delete process.env.HOME; else process.env.HOME = saved.home;
    if (saved.claude === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved.claude;
  });
  const skill = (root: string, name: string, description: string) => { mkdirSync(join(root, name), { recursive: true }); writeFileSync(join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n`); };

  it("view, give a bot a skill, share one for every bot and cancel an edit, on the folders the core was given", async () => {
    const dir = tempDir("skills-core"), home = join(dir, "home");
    process.env.HOME = home; process.env.CLAUDE_CONFIG_DIR = join(home, ".claude");
    const data = join(dir, "data");
    skill(join(home, ".claude", "skills"), "colab-ops", "Run notebooks on Colab");
    skill(join(data, "common-skills"), "ego-browser", "Drive a browser");
    const core: any = new Core({ dataDir: data, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true, routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
    try {
      core.activated = true;
      const run = (cmd: any) => core.handle(cmd, new AbortController().signal);
      const view = await run({ type: "skills.view" });
      expect(() => SkillsView.parse(view)).not.toThrow();
      expect(view.common).toEqual(["ego-browser"]);
      expect(view.skills.map((s: SkillView) => [s.name, s.source, s.category])).toEqual([["ego-browser", "common", "browser"], ["colab-ops", "user", "cloud"]]);
      expect(view.bots.find((b: any) => b.id === MAIN_BOT_ID)).toMatchObject({ running: false, special: [] });

      const given = await run({ type: "skills.setBot", botId: MAIN_BOT_ID, skill: "colab-ops", on: true });
      expect(given.bots.find((b: any) => b.id === MAIN_BOT_ID).special).toEqual(["colab-ops"]);
      await expect(run({ type: "skills.setBot", botId: "nobody", skill: "colab-ops", on: true })).rejects.toThrow();
      await expect(run({ type: "skills.setBot", botId: MAIN_BOT_ID, skill: "ego-browser", on: true })).rejects.toThrow(/already/);
      await expect(run({ type: "skills.setBot", botId: MAIN_BOT_ID, skill: "not-a-skill", on: true })).rejects.toThrow(/No skill/);

      // No bot is at work: sharing applies at once.
      const shared = await run({ type: "skills.common", skill: "colab-ops", op: "add" });
      expect(shared.common.sort()).toEqual(["colab-ops", "ego-browser"]);
      expect(existsSync(join(data, "common-skills", "colab-ops", "SKILL.md"))).toBe(true);
      expect(shared.lastApplied).toMatchObject({ add: ["colab-ops"], auto: true });
      // A head's stamp names the shared set by real folder: the applied link is in it, so each bot restarts once when it is next free.
      const stamp: string[] = core.bots.get(MAIN_BOT_ID).options.pluginStamp();
      expect(stamp.filter((line) => line.startsWith("common:"))).toEqual([`common:colab-ops=${realpathSync.native(join(home, ".claude", "skills", "colab-ops"))}`, `common:ego-browser=${realpathSync.native(join(data, "common-skills", "ego-browser"))}`]);
      const stopped = await run({ type: "skills.common", skill: "ego-browser", op: "remove" });
      expect(stopped.common).toEqual(["colab-ops"]);
      expect((await run({ type: "skills.apply", mode: "cancel" })).pending).toEqual({ add: [], remove: [], whenIdle: false });
    } finally { await core.shutdown?.(); }
  });
});

describe("what the page decides from a view", () => {
  const entry = (name: string, over: Partial<SkillView> = {}): SkillView => ({ name, source: "user", where: "~/.claude/skills", description: "", category: "other", ...over });
  it("groups by category in the categories' order and leaves empty ones out", () => {
    const groups = groupSkills([entry("a", { category: "dev" }), entry("b", { category: "browser" }), entry("c", { category: "dev" })]);
    expect(groups.map((g) => [g.category, g.skills.map((s) => s.name)])).toEqual([["browser", ["b"]], ["dev", ["a", "c"]]]);
    expect(SKILL_CATEGORIES).toHaveLength(8);
    expect(groupSkills([])).toEqual([]);
  });
  it("the shared switch is on for a shared skill unless it is leaving, and for one about to join", () => {
    expect(sharedOn({ source: "common" })).toBe(true);
    expect(sharedOn({ source: "common", pending: "remove" })).toBe(false);
    expect(sharedOn({ source: "user" })).toBe(false);
    expect(sharedOn({ source: "user", pending: "add" })).toBe(true);
    expect(canShare({ source: "plugin", where: "botling.report" })).toBe(false);
    expect(canShare({ source: "folder", where: "special-skills" })).toBe(true);
    expect(canShare({ source: "user", where: "~/.codex/skills" })).toBe(false);
  });
  it("a bot's choices leave out the shared and the plugins' skills and keep a name no source has", () => {
    const view = { skills: [entry("own"), entry("shared", { source: "common" }), entry("plug", { source: "plugin" }), entry("special", { source: "folder" })] };
    expect(botChoices(view, ["own", "lost"]).map((s) => [s.name, "missing" in s ? "missing" : "there"])).toEqual([["own", "there"], ["special", "there"], ["lost", "missing"]]);
  });
  it("counts the edits and names who runs (a few, then +n)", () => {
    expect(pendingCounts({ pending: { add: ["a"], remove: ["b", "c"], whenIdle: false } })).toEqual({ add: 1, remove: 2, any: true });
    expect(pendingCounts({ pending: { add: [], remove: [], whenIdle: false } }).any).toBe(false);
    const running = Array.from({ length: 6 }, (_, i) => ({ id: `b${i}`, name: `Bot ${i}` }));
    expect(runningNames({ running })).toBe("Bot 0, Bot 1, Bot 2, Bot 3 +2");
    expect(runningNames({ running: running.slice(0, 2) })).toBe("Bot 0, Bot 1");
  });
});

type Req = Record<string, any>;
const baseView = (over: Record<string, unknown> = {}) => ({
  skills: [
    { name: "ego-browser", source: "common", where: "common-skills", description: "Drive a browser", category: "browser" },
    { name: "colab-ops", source: "user", where: "~/.claude/skills", description: "Run notebooks", category: "cloud" },
    { name: "botling-report", source: "plugin", where: "botling.report", description: "Reports", category: "writing" },
  ],
  bots: [{ id: "A", name: "Alpha", folder: "/x/a", role: "bot", running: false, special: [] }, { id: "B", name: "Beta", folder: "/x/b", role: "bot", running: false, special: [] }],
  common: ["ego-browser"], pending: { add: [], remove: [], whenIdle: false }, running: [], max: 12, lastApplied: null, ...over,
});

async function mount(component: any, props: Record<string, unknown>) {
  const el = document.createElement("div");
  const root = createRoot(el); (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  await act(async () => root.render(createElement(component, props)));
  await act(async () => {});
  return { el, done: async () => { await act(async () => root.unmount()); (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false; } };
}
const click = async (el: Element | null | undefined) => { expect(el).toBeTruthy(); await act(async () => (el as HTMLElement).click()); };
const button = (el: HTMLElement, text: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === text);
const toggle = (el: HTMLElement, label: string) => el.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement | null;

describe("Settings → Skills page", () => {
  const words = skillsWords("en");
  it("opens the engine matrix by default and shows the winning source in each cell", async () => {
    const view = baseView();
    const skills = [{
      ...view.skills[0], name: "crazy-scientist-hillclimb",
      availableFrom: { claude: ["common-skills"], codex: ["~/.codex/skills"], agy: ["common-skills"] },
    }, {
      ...view.skills[2], availableFrom: { claude: ["botling.report"] },
    }];
    const m = await mount(SkillsSettings, { lang: "en", client: { request: async () => ({ ...view, skills, codexChecked: true }) } as unknown as Client });
    try {
      const rows = [...m.el.querySelectorAll("tbody tr")];
      expect(rows).toHaveLength(2);
      const labels = (row: Element) => [...row.querySelectorAll(".skill-cell-engine [aria-label]")].map(cell => cell.getAttribute("aria-label"));
      expect(labels(rows[0]!)).toEqual([
        "Can use it · Shared in Botling", "Can use it · ~/.codex/skills", "Can use it · Shared in Botling",
      ]);
      expect(labels(rows[1]!)).toEqual(["Can use it · Plugin · botling.report", "Cannot use it", "Cannot use it"]);
      await click(button(m.el, words.lib.sharedList));
      expect(m.el.querySelector("table")).toBeNull();
      expect(toggle(m.el, words.sharedToggle("crazy-scientist-hillclimb"))?.checked).toBe(true);
    } finally { await m.done(); }
  });

  it.each([undefined, false])("labels unconfirmed Codex availability unknown (%s) and exposes the description on hover", async codexChecked => {
    const m = await mount(SkillsSettings, { lang: "en", client: { request: async () => baseView({ codexChecked }) } as unknown as Client });
    try {
      const row = m.el.querySelector("tbody tr")!;
      const codex = row.querySelectorAll(".skill-cell-engine")[1]!.firstElementChild!;
      expect(codex.getAttribute("title")).toBe(words.lib.matrix.unknown);
      expect(codex.querySelector("svg")).not.toBeNull();
      expect(m.el.querySelector('[role="status"]')?.textContent).toBe(words.lib.matrix.codexUnknown);
      const description = row.querySelector(".skill-cell-skill .settings-hint")!;
      expect(description.getAttribute("title")).toBe(description.textContent);
    } finally { await m.done(); }
  });

  it("lists the skills by category, with the shared switch on only for shared ones, and none for a plugin's", async () => {
    const m = await mount(SkillsSettings, { client: { request: async () => baseView() } as unknown as Client, lang: "en" });
    try {
      await click(button(m.el, words.lib.sharedList));
      const headings = [...m.el.querySelectorAll("h3")].map((h) => h.textContent);
      expect(headings).toEqual([words.categories.browser, words.categories.cloud, words.categories.writing]);
      expect(toggle(m.el, words.sharedToggle("ego-browser"))!.checked).toBe(true);
      expect(toggle(m.el, words.sharedToggle("colab-ops"))!.checked).toBe(false);
      expect(toggle(m.el, words.sharedToggle("botling-report"))).toBeNull();
      expect(m.el.textContent).toContain(words.pluginTag);
    } finally { await m.done(); }
  });

  it("a switch sends one common command with the new value and shows the pending mark the core answers with", async () => {
    const calls: Req[] = [];
    const m = await mount(SkillsSettings, { lang: "en", client: { request: async (cmd: Req) => {
      calls.push(cmd);
      if (cmd.type === "skills.common") return baseView({ skills: baseView().skills.map((s) => (s.name === cmd.skill ? { ...s, pending: "add" } : s)), pending: { add: [cmd.skill], remove: [], whenIdle: false }, running: [{ id: "A", name: "Alpha" }] });
      return baseView();
    } } as unknown as Client });
    try {
      await click(button(m.el, words.lib.sharedList));
      await click(toggle(m.el, words.sharedToggle("colab-ops")));
      expect(calls.filter((c) => c.type === "skills.common")).toEqual([{ type: "skills.common", skill: "colab-ops", op: "add" }]);
      expect(m.el.textContent).toContain(words.pendingTag);
      expect(toggle(m.el, words.sharedToggle("colab-ops"))!.checked).toBe(true);
      // Undo goes back through the same command.
      await click(button(m.el, words.undo));
      expect(calls.at(-1)).toEqual({ type: "skills.common", skill: "colab-ops", op: "undo" });
    } finally { await m.done(); }
  });

  it("with bots running, asks before applying: names them, and sends `now` with exactly the ones it showed", async () => {
    const calls: Req[] = [];
    const pending = baseView({ pending: { add: ["colab-ops"], remove: [], whenIdle: false }, running: [{ id: "A", name: "Alpha" }, { id: "B", name: "Beta" }] });
    const m = await mount(SkillsSettings, { lang: "en", client: { request: async (cmd: Req) => { calls.push(cmd); return cmd.type === "skills.apply" && cmd.mode === "now" ? baseView() : pending; } } as unknown as Client });
    try {
      expect(m.el.textContent).toContain(words.runningNow("Alpha, Beta"));
      await click(button(m.el, words.applyNow));
      // The first press only asks; nothing was applied.
      expect(calls.some((c) => c.type === "skills.apply")).toBe(false);
      await click(button(m.el, words.applyConfirm));
      expect(button(m.el, words.applyConfirm)).toBeUndefined(); // the edits applied: the panel is gone
      expect(calls.filter((c) => c.type === "skills.apply")).toEqual([{ type: "skills.apply", mode: "now", seen: ["A", "B"] }]);
    } finally { await m.done(); }
  });

  it("apply when idle and cancel are their own commands", async () => {
    const calls: Req[] = [];
    const pending = baseView({ pending: { add: ["colab-ops"], remove: [], whenIdle: false }, running: [{ id: "A", name: "Alpha" }] });
    const m = await mount(SkillsSettings, { lang: "en", client: { request: async (cmd: Req) => { calls.push(cmd); return cmd.type === "skills.apply" && cmd.mode === "whenIdle" ? { ...pending, pending: { ...pending.pending, whenIdle: true } } : pending; } } as unknown as Client });
    try {
      await click(button(m.el, words.applyWhenIdle));
      expect(calls.at(-1)).toEqual({ type: "skills.apply", mode: "whenIdle" });
      expect(m.el.textContent).toContain(words.waitingIdle);
      expect(button(m.el, words.applyWhenIdle)).toBeUndefined();
      await click(button(m.el, words.applyCancel));
      expect(calls.at(-1)).toEqual({ type: "skills.apply", mode: "cancel" });
    } finally { await m.done(); }
  });

  it("a double tap sends one command; a refused apply is shown and the page looks again", async () => {
    let release: (value: unknown) => void = () => {};
    const calls: Req[] = [];
    const m = await mount(SkillsSettings, { lang: "en", client: { request: async (cmd: Req) => {
      calls.push(cmd);
      if (cmd.type === "skills.common") return new Promise((resolve) => { release = resolve; });
      return baseView();
    } } as unknown as Client });
    try {
      await click(button(m.el, words.lib.sharedList));
      const box = toggle(m.el, words.sharedToggle("colab-ops"))!;
      await act(async () => { box.click(); box.click(); });
      expect(calls.filter((c) => c.type === "skills.common")).toHaveLength(1);
      await act(async () => release(baseView()));
    } finally { await m.done(); }

    const m2 = await mount(SkillsSettings, { lang: "en", client: { request: async (cmd: Req) => {
      if (cmd.type === "skills.apply") throw Object.assign(new Error("A bot has started working since you looked: Gamma. Look again."), { error: { message: "A bot has started working since you looked: Gamma. Look again." } });
      return baseView({ pending: { add: ["colab-ops"], remove: [], whenIdle: false }, running: [{ id: "A", name: "Alpha" }] });
    } } as unknown as Client });
    try {
      await click(button(m2.el, words.applyNow)); await click(button(m2.el, words.applyConfirm));
      expect(m2.el.querySelector('[role="alert"]')?.textContent).toContain("Look again");
      expect(button(m2.el, words.applyConfirm)).toBeUndefined(); // back to the first step
    } finally { await m2.done(); }
  });

  it("a green toast tells what applied by itself while the page was open, and Dismiss hides it", async () => {
    const at = Date.now() + 10;
    const applied = baseView({ lastApplied: { at, add: ["colab-ops"], remove: [], failed: [], bots: 2, auto: true } });
    const m = await mount(SkillsSettings, { lang: "en", client: { request: async () => applied } as unknown as Client });
    try {
      expect(m.el.querySelector(".plugins-toast")?.textContent).toContain(words.toast(1, 0, 2));
      await click(button(m.el, words.dismiss));
      expect(m.el.querySelector(".plugins-toast")).toBeNull();
    } finally { await m.done(); }
    // What was applied before the page opened is not announced.
    const old = await mount(SkillsSettings, { lang: "en", client: { request: async () => baseView({ lastApplied: { at: 5, add: ["x"], remove: [], failed: [], bots: 1, auto: true } }) } as unknown as Client });
    try { expect(old.el.querySelector(".plugins-toast")).toBeNull(); } finally { await old.done(); }
  });

  it("looks again every 3 s only while edits are pending, and stops when they are gone or the page closes", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let answer = baseView({ pending: { add: ["colab-ops"], remove: [], whenIdle: true }, running: [{ id: "A", name: "Alpha" }] });
      const views: number[] = [];
      const m = await mount(SkillsSettings, { lang: "en", client: { request: async (cmd: Req) => { if (cmd.type === "skills.view") views.push(Date.now()); return answer; } } as unknown as Client });
      try {
        await click(button(m.el, words.lib.sharedList));
        expect(views).toHaveLength(1);
        await act(async () => { vi.advanceTimersByTime(3_000); });
        expect(views).toHaveLength(2);
        // The edits applied (by themselves): the next look sees none and the looking stops.
        answer = baseView();
        await act(async () => { vi.advanceTimersByTime(3_000); });
        expect(views).toHaveLength(3);
        await act(async () => { vi.advanceTimersByTime(9_000); });
        expect(views).toHaveLength(3);
        expect(vi.getTimerCount()).toBe(0);
        answer = baseView({ pending: { add: ["colab-ops"], remove: [], whenIdle: false }, running: [{ id: "A", name: "Alpha" }] });
        await click(toggle(m.el, words.sharedToggle("colab-ops")));
        expect(vi.getTimerCount()).toBe(1);
      } finally { await m.done(); }
      expect(vi.getTimerCount()).toBe(0);
      const before = views.length;
      await act(async () => { vi.advanceTimersByTime(9_000); });
      expect(views).toHaveLength(before);
      // Nothing pending from the start: it never looks again by itself.
      const quiet = await mount(SkillsSettings, { lang: "en", client: { request: async () => baseView() } as unknown as Client });
      try { expect(vi.getTimerCount()).toBe(0); } finally { await quiet.done(); }
    } finally { vi.useRealTimers(); }
  });

  it("an answer that is not a skills view is not drawn: the page says skills are unavailable", async () => {
    const m = await mount(SkillsSettings, { lang: "en", client: { request: async () => ({ engineDefaults: {} }) } as unknown as Client });
    try { expect(m.el.textContent).toContain(words.unavailable); expect(m.el.querySelector("input")).toBeNull(); } finally { await m.done(); }
    // A command whose answer is not a view keeps the view there is and says so.
    const m2 = await mount(SkillsSettings, { lang: "en", client: { request: async (cmd: Req) => (cmd.type === "skills.common" ? { nope: true } : baseView()) } as unknown as Client });
    try {
      await click(button(m2.el, words.lib.sharedList));
      await click(toggle(m2.el, words.sharedToggle("colab-ops")));
      expect(m2.el.textContent).toContain(words.unavailable);
      expect(toggle(m2.el, words.sharedToggle("colab-ops"))).not.toBeNull();
    } finally { await m2.done(); }
  });

  it("speaks Traditional Chinese", async () => {
    const m = await mount(SkillsSettings, { client: { request: async () => baseView({ pending: { add: ["colab-ops"], remove: [], whenIdle: false } }) } as unknown as Client, lang: "zh-Hant" });
    try { await click(button(m.el, "共用設定")); expect(m.el.textContent).toContain("待套用"); expect(m.el.textContent).toContain("瀏覽器"); } finally { await m.done(); }
  });
});

describe("a bot's Skills block", () => {
  const words = skillsWords("en");
  it("lists what only this bot could have, says the shared ones once, and gives or takes one with a single command", async () => {
    const calls: Req[] = [];
    let special: string[] = [];
    const m = await mount(BotSkills, { botId: "A", lang: "en", onProblem: () => {}, onOpenSkills: () => calls.push({ type: "open" }), client: { request: async (cmd: Req) => {
      calls.push(cmd);
      if (cmd.type === "skills.setBot") special = cmd.on ? [...special, cmd.skill] : special.filter((n) => n !== cmd.skill);
      const view = baseView();
      return { ...view, bots: view.bots.map((b) => (b.id === "A" ? { ...b, special } : b)) };
    } } as unknown as Client });
    try {
      expect(m.el.textContent).toContain("ego-browser"); // the shared one, said once
      expect(toggle(m.el, words.botToggle("ego-browser"))).toBeNull();
      expect(toggle(m.el, words.botToggle("botling-report"))).toBeNull();
      expect(toggle(m.el, words.botToggle("colab-ops"))!.checked).toBe(false);
      expect(m.el.textContent).toContain(words.botCount(0, 12));
      await click(toggle(m.el, words.botToggle("colab-ops")));
      expect(calls.filter((c) => c.type === "skills.setBot")).toEqual([{ type: "skills.setBot", botId: "A", skill: "colab-ops", on: true }]);
      expect(toggle(m.el, words.botToggle("colab-ops"))!.checked).toBe(true);
      expect(m.el.textContent).toContain(words.botCount(1, 12));
      await click(toggle(m.el, words.botToggle("colab-ops")));
      expect(calls.at(-1)).toEqual({ type: "skills.setBot", botId: "A", skill: "colab-ops", on: false });
      // The shared list is edited elsewhere: the link opens that page.
      await click(button(m.el, words.editShared));
      expect(calls.at(-1)).toEqual({ type: "open" });
    } finally { await m.done(); }
  });

  it("at the most, the switches that are off cannot be turned on; a name no source has can still be taken away", async () => {
    const twelve = Array.from({ length: 12 }, (_, i) => `s${i}`);
    const view = baseView();
    const m = await mount(BotSkills, { botId: "A", lang: "en", onProblem: () => {}, client: { request: async () => ({ ...view, bots: [{ ...view.bots[0]!, special: [...twelve.slice(0, 11), "lost-one"] }] }) } as unknown as Client });
    try {
      expect(toggle(m.el, words.botToggle("colab-ops"))!.disabled).toBe(true);
      expect(toggle(m.el, words.botToggle("lost-one"))!.disabled).toBe(false);
      expect(m.el.textContent).toContain(words.missing);
      expect(m.el.textContent).toContain(words.botFull);
    } finally { await m.done(); }
  });

  it("a double tap gives once: one command while the first is under way", async () => {
    let release: (value: unknown) => void = () => {};
    const calls: Req[] = [];
    const m = await mount(BotSkills, { botId: "A", lang: "en", onProblem: () => {}, client: { request: async (cmd: Req) => {
      calls.push(cmd);
      if (cmd.type === "skills.setBot") return new Promise((resolve) => { release = resolve; });
      return baseView();
    } } as unknown as Client });
    try {
      const box = toggle(m.el, words.botToggle("colab-ops"))!;
      await act(async () => { box.click(); box.click(); });
      expect(calls.filter((c) => c.type === "skills.setBot")).toHaveLength(1);
      await act(async () => release(baseView()));
    } finally { await m.done(); }
  });

  it("a refused give is reported through onProblem", async () => {
    const problems: (string | null)[] = [];
    const m = await mount(BotSkills, { botId: "A", lang: "en", onProblem: (p: string | null) => problems.push(p), client: { request: async (cmd: Req) => {
      if (cmd.type === "skills.setBot") throw new Error("A bot has at most 12 special skills.");
      return baseView();
    } } as unknown as Client });
    try {
      await click(toggle(m.el, words.botToggle("colab-ops")));
      expect(problems.at(-1)).toContain("at most 12");
    } finally { await m.done(); }
  });

  it("shows nothing for an answer that is not a skills view (a client that answers every command alike)", async () => {
    const m = await mount(BotSkills, { botId: "A", lang: "en", onProblem: () => {}, client: { request: async () => ({ engineDefaults: {} }) } as unknown as Client });
    try { expect(m.el.textContent).toBe(""); } finally { await m.done(); }
  });

  it("a bot's settings show the block only when the bot has a Claude head", async () => {
    const botView = (engines: string[]) => ({ botId: "A", engines, primary: null, primaryEffective: engines[0], model: null, effort: null, efforts: { claude: null, codex: null, agy: null }, subagentModel: null, codexModel: null });
    for (const [engines, shown] of [[["claude"], true], [["codex", "claude"], true], [["codex"], false], [["agy"], false]] as const) {
      const m = await mount(BotSettings, { bot: { id: "A", heads: engines } as any, settings: settingsView({}), client: { request: async (cmd: Req) => {
        if (cmd.type === "bot.settings") return botView([...engines]);
        if (cmd.type === "skills.view") return baseView();
        return { models: [], status: "error", source: "", message: "x" };
      } } as unknown as Client });
      try { expect(!!toggle(m.el, words.botToggle("colab-ops")), engines.join("+")).toBe(shown); } finally { await m.done(); }
    }
  });

  it("shows nothing for a bot the view does not know", async () => {
    const m = await mount(BotSkills, { botId: "ZZZ", lang: "en", onProblem: () => {}, client: { request: async () => baseView() } as unknown as Client });
    try { expect(m.el.textContent).toBe(""); } finally { await m.done(); }
  });
});
