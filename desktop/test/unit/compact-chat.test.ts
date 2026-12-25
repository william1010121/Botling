// @vitest-environment jsdom
// Botling 3's compact chat (part B): one-line choices (a click sends; no Submit for one single-choice question; Other as
// one inline input; Skip and Ignore as small icons), marking the newest row, reactions and read marks on hover, and the ⚙
// popover beside send (it writes the bot's own settings). The page's actions are recorded by Web/src/bridge.ts.
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { fake } from "../helpers/typed-fakes";
import { sent } from "../../../Web/src/bridge";
import { messageElement } from "../../../Web/src/messages";
import { fallbackChoices } from "../../../Web/src/component-live";
import { setLanguage } from "../../../Web/src/i18n";
import { markLatest } from "../../../Web/src/turns";
import { setComposerHost, type ComposerHost, type ModelCatalog, type ModelChange, type ModelPreferences } from "../../../Web/src/composer-host";
import { SessionSettings, effortLevels, sessionRows } from "../../../Web/src/session-settings";
import { readChatCss } from "../../../Web/test/helpers/chat-css";
import { parseCssRules } from "../helpers/css-rules";
import { COMPOSER_MODEL_KEYS, composerModelChange } from "../../src/renderer/chat-frame/composer-model-keys";
import { Composer, slashItemsOf } from "../../../Web/src/composer";
import type { ChatState } from "../../../Web/src/types";
import type { BotView } from "../../src/contract";
import type { MessageView, QuestionView } from "../../../Web/src/types";
import { drainMicrotasks } from "../helpers/wait-c";

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

const option = (label: string, extra: Partial<QuestionView["options"][number]> = {}) => ({ label, detail: null, recommended: false, ...extra });
const message = (extra: Partial<MessageView> = {}): MessageView => ({
  id: "q1", role: "bot", text: "Which?", stamp: null, avatar: null, choices: [option("Now", { detail: "works at once", recommended: true }), option("Later")],
  chosen: null, answer: null, open: true, attachments: null, replyTo: null, replyPreview: null, openable: false, ...extra,
});
const single: QuestionView = { question: "Pick one", multiple: false, options: [option("Postgres", { detail: "managed", recommended: true }), option("SQLite")] };
const group = (questions: QuestionView[], extra: Partial<MessageView> = {}) => message({ questions, choices: questions[0]!.options, ...extra });
const enter = (input: HTMLInputElement) => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
const type = (input: HTMLInputElement, value: string) => { input.value = value; input.dispatchEvent(new Event("input")); };

beforeEach(() => { sent.length = 0; document.body.innerHTML = ""; document.body.className = ""; setLanguage("en"); });

describe("one-line choices: a question group", () => {
  it("one single-choice question has no Submit: a click sends the answer, and a double click sends one", () => {
    const row = messageElement(group([single]), {});
    expect(row.querySelector(".question-submit")).toBeNull();
    expect(row.querySelector(".question-group")?.classList.contains("instant")).toBe(true);
    const [first] = row.querySelectorAll<HTMLButtonElement>(".question-option");
    first!.click();
    first!.click();
    row.querySelectorAll<HTMLButtonElement>(".question-option")[1]!.click();
    expect(sent).toEqual([{ type: "answer", messageID: "q1", text: "", picks: [{ options: [0] }] }]);
  });

  it("draws each option as one line: label, a separate Recommended tag, and the short note", () => {
    const [recommended, plain] = messageElement(group([single]), {}).querySelectorAll<HTMLElement>(".question-option");
    expect(recommended!.querySelector(".question-label")?.textContent).toBe("Postgres");
    expect(recommended!.querySelector(".question-tag")?.textContent).toBe("Recommended");
    expect(recommended!.querySelector(".detail")?.textContent).toBe("managed");
    expect(plain!.querySelector(".question-tag")).toBeNull();
  });

  it("Enter in Other sends the words once; an empty Other sends nothing; Other and Skip share one line", () => {
    const row = messageElement(group([single]), {});
    const line = row.querySelector<HTMLElement>(".question-other")!;
    expect(line.querySelector(".question-skip")).not.toBeNull();
    const input = line.querySelector("input")!;
    enter(input);
    expect(sent).toEqual([]);
    type(input, "  MySQL ");
    enter(input);
    enter(input);
    expect(sent).toEqual([{ type: "answer", messageID: "q1", text: "", picks: [{ options: [], other: "MySQL" }] }]);
  });

  it("Skip is a small icon (name and tooltip, no words) and sends a skipped answer once", () => {
    const row = messageElement(group([single]), {});
    const skip = row.querySelector<HTMLButtonElement>(".question-skip")!;
    expect(skip.querySelector("svg")).not.toBeNull();
    expect(skip.textContent).toBe("");
    expect(skip.getAttribute("aria-label")).toBe("Skip");
    expect(skip.title).toBe("Skip");
    skip.click();
    skip.click();
    expect(sent).toEqual([{ type: "answer", messageID: "q1", text: "", picks: [{ options: [], skipped: true }] }]);
  });

  it("a multiple-choice question, or more than one question, keeps Submit and a click sends nothing", () => {
    for (const questions of [[{ ...single, multiple: true }], [single, single]]) {
      const row = messageElement(group(questions), {});
      expect(row.querySelector(".question-submit")).not.toBeNull();
      expect(row.querySelector(".question-group")?.classList.contains("instant")).toBe(false);
      row.querySelector<HTMLButtonElement>(".question-option")!.click();
      expect(sent).toEqual([]);
    }
  });

  it("Ignore is a small icon at the end of the Other line, and still dismisses (one question only)", () => {
    const row = messageElement(group([single], { canIgnoreQuestion: true }), {});
    const ignore = row.querySelector<HTMLButtonElement>(".question-other .question-ignore")!;
    expect(ignore.textContent).toBe("");
    expect(ignore.getAttribute("aria-label")).toBe("Ignore");
    ignore.click();
    expect(sent).toEqual([{ type: "ignoreQuestion", messageID: "q1" }]);
    // Several questions: one Ignore for the whole card goes under it, not on one question's line.
    const many = messageElement(group([single, single], { canIgnoreQuestion: true }), {});
    expect(many.querySelector(".question-other .question-ignore")).toBeNull();
    expect(many.querySelector(".question-ignore")).not.toBeNull();
  });
});

describe("one-line choices: a plain question", () => {
  it("a click sends one choose, even on a double click", () => {
    const row = messageElement(message(), {});
    const [first, second] = row.querySelectorAll<HTMLButtonElement>(".choice");
    first!.click();
    first!.click();
    second!.click();
    expect(sent).toEqual([{ type: "choose", messageID: "q1", index: 0 }]);
    expect([...row.querySelectorAll<HTMLButtonElement>(".choice")].every((button) => button.disabled)).toBe(true);
  });

  it("shows label, Recommended tag and note on one line", () => {
    const first = messageElement(message(), {}).querySelector<HTMLElement>(".choice")!;
    expect([first.querySelector(".question-label")?.textContent, first.querySelector(".question-tag")?.textContent, first.querySelector(".detail")?.textContent]).toEqual(["Now", "Recommended", "works at once"]);
  });

  it("has an inline Other: Enter sends the words once; Ignore sits at the end of that line", () => {
    const row = messageElement(message({ canIgnoreQuestion: true }), {});
    const input = row.querySelector<HTMLInputElement>(".question-other input")!;
    type(input, " something else ");
    enter(input);
    enter(input);
    row.querySelector<HTMLButtonElement>(".choice")!.click();
    expect(sent).toEqual([{ type: "answer", messageID: "q1", text: "something else" }]);
    expect(row.querySelector(".question-other .question-ignore")).not.toBeNull();
  });

  it("a tool question (Allow / Deny) takes no words: no Other line, and Ignore stays under the buttons", () => {
    const row = messageElement(message({ choices: [option("Allow once", { action: "allowOnce" }), option("Deny", { action: "deny" })], canIgnoreQuestion: true }), {});
    expect(row.querySelector(".question-other")).toBeNull();
    expect(row.querySelector(".question-ignore")).not.toBeNull();
    row.querySelector<HTMLButtonElement>(".choice")!.click();
    expect(sent).toEqual([{ type: "choose", messageID: "q1", index: 0 }]);
  });

  it("an answered question draws no Other line", () => {
    expect(messageElement(message({ open: false, chosen: 0 }), {}).querySelector(".question-other")).toBeNull();
  });
});

describe("the newest row", () => {
  it("marks the newest message's row, and only that one", () => {
    const list = document.createElement("div");
    list.innerHTML = '<div class="row" data-id="a"></div><div class="row" data-id="b"></div>';
    markLatest(list, "a");
    markLatest(list, "b");
    expect([...list.children].map((row) => row.classList.contains("latest"))).toEqual([false, true]);
    markLatest(list, null);
    expect(list.querySelector(".latest")).toBeNull();
  });
});

describe("reactions and read marks only on hover", () => {
  it("hides the reaction row and the read marks until the row is hovered, except on the newest message", () => {
    // A selector list is split at its top-level commas only: `:is(:hover, :focus-within)` stays inside its one selector.
    const rules = parseCssRules(readChatCss());
    const declOf = (selector: string) => Object.fromEntries(rules.filter((rule) => rule.media === "" && rule.selectors.includes(selector)).flatMap((rule) => [...rule.decls])) as Record<string, string>;
    expect(declOf(".message-footer > .reactions:not(.has-reactions)")).toMatchObject({ opacity: "0", "pointer-events": "none" });
    expect(declOf(".row:not(.latest) .message-footer > .seen-marks")).toMatchObject({ opacity: "0", "pointer-events": "none" });
    expect(declOf(".row:not(.latest):is(:hover, :focus-within) .message-footer > .seen-marks"), "hover shows the read marks").toMatchObject({ opacity: "1", "pointer-events": "auto" });
    expect(declOf(".row:is(:hover, :focus-within) .message-footer > .reactions:not(.has-reactions)").opacity, "hover shows the reaction row").toBe("1");
  });

  it("a reaction already given keeps its chip in sight (has-reactions); an empty row does not", () => {
    const base = message({ choices: null, reactionEnabled: true, open: false });
    expect(messageElement({ ...base, reactions: [{ emoji: "👍", actors: ["you"], own: true }] }, {}).querySelector(".reactions")?.classList.contains("has-reactions")).toBe(true);
    expect(messageElement(base, {}).querySelector(".reactions")?.classList.contains("has-reactions")).toBe(false);
  });
});

/** A bot's settings as bot.settings answers, and a host that records what the ⚙ popover writes. */
const settings = (extra: Partial<ModelPreferences> = {}): ModelPreferences => ({
  botId: "B", engines: ["claude", "codex"], primaryEffective: "claude", model: "opus", codexModel: null, agyModel: null, effort: "medium",
  efforts: { claude: "medium", codex: null, agy: null }, subagentModel: "sonnet", subagentEffort: "high", codexWorkers: null, ...extra,
});
const catalog = (efforts: string[] | null = ["low", "medium", "high"]): ModelCatalog => ({ status: "ready", message: "", models: [
  { id: "opus", name: "Opus 5.5", isDefault: true, efforts }, { id: "sonnet", name: "Sonnet 5.5", isDefault: false, efforts }, { id: "default", name: "Default (recommended)", isDefault: false, efforts },
] });
function host(overrides: Partial<ComposerHost> = {}, current = settings()) {
  const writes: ModelChange[] = [];
  const opened: string[] = [];
  const value: ComposerHost = {
    modelSettings: async () => current,
    modelCatalog: async () => catalog(),
    configureModels: async (_bot, change) => { writes.push(change); current = { ...current, ...(change as Partial<ModelPreferences>) }; return current; },
    openBotSettings: () => { opened.push("full"); },
    send: async () => {},
    ...overrides,
  };
  setComposerHost(value);
  return { writes, opened, value };
}
const flush = () => drainMicrotasks();
async function popover(overrides: Partial<ComposerHost> = {}, current = settings()) {
  const h = host(overrides, current);
  const root = document.createElement("div");
  document.body.append(root);
  const session = new SessionSettings(root);
  root.append(session.button);
  session.sync("B", "botling");
  await session.open("B", "botling");
  await flush();
  return { ...h, root, session, panel: () => root.querySelector<HTMLElement>(".session-popover")! };
}
const pick = (select: HTMLSelectElement, value: string) => { select.value = value; select.dispatchEvent(new Event("change")); };
afterEach(() => setComposerHost(null));

describe("the ⚙ popover", () => {
  it("names the routed model even when its engine is absent from the bot", async () => {
    setLanguage("zh-Hant");
    const modelCatalog = vi.fn<NonNullable<ComposerHost["modelCatalog"]>>(async (_bot, engine) => engine === "codex"
      ? { ...catalog(), models: [{ id: "gpt-6.2-sol", name: "GPT-6.2 Sol", isDefault: false, efforts: null }] }
      : catalog());
    const { panel } = await popover({ modelCatalog }, settings({
      engines: ["claude"],
      workerRoutes: { claude: { engine: "codex", model: "gpt-6.2-sol", effort: "medium" } },
    }));
    expect(modelCatalog.mock.calls).toEqual([["B", "claude"], ["B", "codex"]]);
    expect(panel().querySelector(".session-status")?.textContent).toContain("預設（GPT-6.2 Sol）");
    expect(panel().querySelector('.session-status [role="img"]')?.getAttribute("aria-label")).toBe("Codex");
    expect(panel().querySelector<HTMLSelectElement>('[data-field="claude.workers.model"]')?.value).toBe("sonnet");
  });

  it("prefers project workerRoute over global workerRoutes in the dispatch summary", async () => {
    setLanguage("zh-Hant");
    const modelCatalog = vi.fn<NonNullable<ComposerHost["modelCatalog"]>>(async (_bot, engine) => engine === "codex"
      ? { ...catalog(), models: [{ id: "gpt-5.3-codex", name: "GPT-5.3 Codex", isDefault: false, efforts: null }] }
      : catalog());
    const { panel } = await popover({ modelCatalog }, settings({
      engines: ["claude"],
      workerRoutes: { claude: { engine: "agy", model: "gemini-4-flash", effort: "low" } },
      workerRoute: { engine: "codex", model: "gpt-5.3-codex", effort: "high" },
    }));
    expect(modelCatalog.mock.calls).toEqual([["B", "claude"], ["B", "codex"]]);
    expect(panel().querySelector(".session-status")?.textContent).toContain("預設（GPT-5.3 Codex）");
    expect(panel().querySelector('.session-status [role="img"]')?.getAttribute("aria-label")).toBe("Codex");
  });

  it("shows the button only where the app can read and write the bot's settings", () => {
    const session = new SessionSettings(document.createElement("div"));
    setComposerHost(null);
    session.sync("B", "botling");
    expect(session.button.hidden).toBe(true);
    host();
    session.sync("B", "botling");
    expect(session.button.hidden).toBe(false);
    expect(session.button.getAttribute("aria-label")).toBe("Model settings for this bot");
    session.sync("B", "botling", false);
    expect(session.button.hidden).toBe(true);
  });

  it("is a grid: Head and Workers rows with a model and an effort select, titled with the bot (not 'this conversation')", async () => {
    const { panel } = await popover();
    expect(panel().querySelector(".session-title")?.textContent).toBe("This bot · botling");
    const selects = [...panel().querySelectorAll<HTMLSelectElement>(".session-grid > .session-select")];
    expect(selects.map((s) => [s.dataset.field, s.value])).toEqual([
      ["claude.head.model", "opus"], ["claude.head.effort", "medium"], ["claude.workers.model", "sonnet"], ["claude.workers.effort", "high"]]);
    expect([...panel().querySelectorAll<HTMLOptionElement>('[data-field="claude.head.model"] option')].map((o) => o.textContent)).toEqual(["Default", "Opus 5.5", "Sonnet 5.5"]);
    // No skills, no session-versus-default switch.
    expect(panel().textContent).not.toMatch(/skill/i);
    expect(panel().querySelector("input[type=checkbox], [role=switch]")).toBeNull();
  });

  it("writes the bot's own settings with the calls the bot settings page makes", async () => {
    const { writes, panel } = await popover();
    pick(panel().querySelector('[data-field="claude.head.model"]')!, "sonnet");
    await flush();
    pick(panel().querySelector('[data-field="claude.head.effort"]')!, "high");
    await flush();
    pick(panel().querySelector('[data-field="claude.workers.model"]')!, "");
    await flush();
    pick(panel().querySelector('[data-field="claude.workers.effort"]')!, "low");
    await flush();
    expect(writes).toEqual([{ model: "sonnet" }, { efforts: { claude: "high" } }, { subagentModel: null }, { subagentEffort: "low" }]);
  });

  it("a second change waits while one is being saved (and the send button is held)", async () => {
    let release: (value: ModelPreferences) => void = () => {};
    const calls: ModelChange[] = [];
    const { panel, session } = await popover({ configureModels: (_bot, change) => { calls.push(change); return new Promise((resolve) => { release = resolve; }); } });
    pick(panel().querySelector('[data-field="claude.head.model"]')!, "sonnet");
    expect(session.blocked("B")).toBe(true);
    void session.save({ model: "opus" });
    void session.save({ subagentModel: null });
    expect(calls).toEqual([{ model: "sonnet" }]);
    release(settings({ model: "sonnet" }));
    await flush();
    expect(session.blocked("B")).toBe(false);
  });

  it("shows a failed save and keeps the popover open", async () => {
    const { panel } = await popover({ configureModels: async () => { throw new Error("no such model"); } });
    pick(panel().querySelector('[data-field="claude.head.model"]')!, "sonnet");
    await flush();
    expect(panel().querySelector('.session-status[role="alert"]')?.textContent).toBe("no such model");
  });

  it("keeps the other engines' workers in one folded row (icons, a note), opening to their own rows", async () => {
    const { panel, writes } = await popover({}, settings({ codexWorkers: { model: "gpt-x", effort: null, fast: true } }));
    const toggle = panel().querySelector<HTMLButtonElement>(".session-more-toggle")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.querySelector('svg[data-engine="codex"]')).not.toBeNull();
    expect(toggle.title).toBe("Other workers");
    expect(panel().querySelector(".session-others")).toBeNull();
    toggle.click();
    pick(panel().querySelector('[data-field="codex.workers.effort"]')!, "high");
    await flush();
    // The Codex workers' other choices (model, fast mode) are kept when one changes.
    expect(writes).toEqual([{ codexWorkers: { model: "gpt-x", effort: "high", fast: true } }]);
  });

  it("'Full settings…' opens the bot's settings page and closes the popover", async () => {
    const { panel, opened } = await popover();
    panel().querySelector<HTMLButtonElement>(".session-full")!.click();
    expect(opened).toEqual(["full"]);
    expect(document.querySelector(".session-popover")).toBeNull();
  });

  it("closes on Escape and on a press outside, and not on a press inside", async () => {
    const { panel, root } = await popover();
    panel().dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(root.querySelector(".session-popover")).not.toBeNull();
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(root.querySelector(".session-popover")).toBeNull();
    const again = await popover();
    again.panel().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(document.querySelector(".session-popover")).toBeNull();
  });

  it("rows follow the bot's primary engine, and effort levels follow the model", () => {
    const rows = sessionRows(settings({ engines: ["codex", "claude"], primaryEffective: "codex", codexModel: "gpt-x" }));
    expect([rows.head.engine, rows.workers.engine, rows.others.map((row) => row.engine)]).toEqual(["codex", "codex", ["claude"]]);
    expect(rows.head.modelChange("m")).toEqual({ codexModel: "m" });
    expect(effortLevels("agy", null, catalog())).toEqual(["low", "medium", "high"]);
    expect(effortLevels("claude", "opus", catalog(["low", "max"]))).toEqual(["low", "max"]);
    expect(effortLevels("codex", "opus", catalog(["low", "xhigh"]))).toEqual(["low", "xhigh", "max"]);
    expect(effortLevels("claude", "opus", undefined)).toEqual(["low", "medium", "high"]);
  });

  it("the chat page's relay lets exactly these fields through", () => {
    expect([...COMPOSER_MODEL_KEYS].sort()).toEqual(["agyModel", "agyWorkerEffort", "agyWorkerModel", "codexModel", "codexWorkers", "effort", "efforts", "graphicMode", "model", "polishedMode", "slidesMode", "subagentEffort", "subagentModel", "ticketMode", "ticketTarget"]);
  });

  it("styles it as a grid with a model column and an effort column", () => {
    const rules = parseCssRules(readChatCss());
    const declOf = (selector: string) => Object.fromEntries(rules.filter((rule) => rule.media === "" && rule.selectors.includes(selector)).flatMap((rule) => [...rule.decls])) as Record<string, string>;
    expect(declOf(".session-grid")).toMatchObject({ display: "grid", "grid-template-columns": "64px minmax(0, 1fr) 96px" });
    expect(declOf(".session-open[hidden]").display).toBe("none");
  });
});
afterEach(() => vi.restoreAllMocks());

describe("review probes (bot/compact-ui-chat)", () => {
  it("the relay takes only a plain object of the listed fields: primary, prototype keys, arrays and empty changes are refused", () => {
    expect(composerModelChange({ subagentModel: "sonnet", efforts: { claude: "high" } })).toEqual({ subagentModel: "sonnet", efforts: { claude: "high" } });
    for (const bad of [{ primary: "codex" }, { model: "opus", primary: "codex" }, JSON.parse('{"__proto__":{"model":"x"}}'), JSON.parse('{"constructor":1}'), { toString: 1 }, {}, [], ["model"], null, undefined, "model", 3])
      expect(composerModelChange(bad), JSON.stringify(bad)).toBeNull();
  });

  it("while a ⚙ change is being saved, neither the send button nor Return sends", async () => {
    let release: (value: ModelPreferences) => void = () => {};
    const send = vi.fn(async () => {});
    host({ send, configureModels: () => new Promise<ModelPreferences>((resolve) => { release = resolve; }) });
    const composer = new Composer(document.body);
    composer.update({ botID: "B", botName: "botling", placeholder: "Message", pendingFiles: [], replyingTo: null } as unknown as ChatState);
    composer.setText("hello");
    const button = document.querySelector<HTMLButtonElement>(".send")!;
    expect(button.disabled).toBe(false);
    const session = (composer as unknown as { session: SessionSettings }).session;
    void session.save({ model: "sonnet" });
    expect(button.disabled).toBe(true);
    expect(composer.submit()).toBe(false);
    expect(send).not.toHaveBeenCalled();
    release(settings({ model: "sonnet" }));
    await flush();
    expect(button.disabled).toBe(false);
    composer.view.destroy();
  });

  it("an answer for a popover that was closed and opened again does not overwrite the newer one", async () => {
    let first: (value: ModelPreferences) => void = () => {};
    let calls = 0;
    const h = host({ modelSettings: () => (++calls === 1 ? new Promise<ModelPreferences>((resolve) => { first = resolve; }) : Promise.resolve(settings({ model: "sonnet" }))) });
    void h;
    const root = document.createElement("div");
    document.body.append(root);
    const session = new SessionSettings(root);
    session.sync("B", "botling");
    void session.open("B", "botling");
    session.close(false);
    await session.open("B", "botling");
    await flush();
    first(settings({ model: "opus" }));
    await flush();
    expect(root.querySelector<HTMLSelectElement>('[data-field="claude.head.model"]')!.value).toBe("sonnet");
  });

  it("switching to another bot, or to a chat without the settings (a worker's), closes the popover", async () => {
    const one = await popover();
    one.session.sync("B", "botling");
    expect(one.panel()).not.toBeNull();
    one.session.sync("C", "other");
    expect(one.root.querySelector(".session-popover")).toBeNull();
    document.body.innerHTML = "";
    const two = await popover();
    two.session.sync("B", "botling", false);
    expect(two.root.querySelector(".session-popover")).toBeNull();
  });

  it("a plain question's empty Other sends nothing on Enter", () => {
    const row = messageElement(message(), {});
    const input = row.querySelector<HTMLInputElement>(".question-other input")!;
    type(input, "   ");
    enter(input);
    expect(sent).toEqual([]);
    expect(input.disabled).toBe(false);
  });

  it("an Antigravity model whose id names its level shows that level as its effort, greyed out (head, and workers on the head's model)", async () => {
    setLanguage("en");
    const agy = settings({ engines: ["agy"], primaryEffective: "agy", agyModel: "gemini-4-neon-low", efforts: { claude: null, codex: null, agy: "high" }, agyWorkerModel: null, agyWorkerEffort: "medium" });
    const { panel } = await popover({}, agy);
    for (const side of ["head", "workers"]) {
      const effort = panel().querySelector<HTMLSelectElement>(`[data-field="agy.${side}.effort"]`)!;
      expect(effort.disabled).toBe(true);
      expect(effort.value).toBe("low");
      expect(effort.title).toBe("This model sets its own effort (low); choose another model to change it.");
    }
    document.body.innerHTML = "";
    // Workers on a model with no level in its id: their effort is theirs to set.
    const own = await popover({}, { ...agy, agyWorkerModel: "gemini-pro-orchestrator-neon" });
    const workers = own.panel().querySelector<HTMLSelectElement>('[data-field="agy.workers.effort"]')!;
    expect(workers.disabled).toBe(false);
    expect(workers.value).toBe("medium");
  });

  it("a primary engine the bot does not have falls back to its first engine; a saved model the list lacks stays listed", async () => {
    expect(sessionRows(settings({ engines: ["codex", "claude"], primaryEffective: "agy" })).head.engine).toBe("codex");
    const { panel } = await popover({}, settings({ model: "opus-old" }));
    const select = panel().querySelector<HTMLSelectElement>('[data-field="claude.head.model"]')!;
    expect(select.value).toBe("opus-old");
    expect([...select.options].map((o) => o.textContent)).toEqual(["Default", "Opus 5.5", "Sonnet 5.5", "opus-old (saved)"]);
  });

  it("a late catalog or save answer for one bot is not drawn in another bot's popover", async () => {
    const catalogB: ((value: ModelCatalog) => void)[] = [];
    let saveB: (value: ModelPreferences) => void = () => {};
    host({
      modelSettings: async (bot) => settings({ botId: bot, model: null }),
      modelCatalog: (bot) => (bot === "B" ? new Promise<ModelCatalog>((resolve) => { catalogB.push(resolve); }) : Promise.resolve(catalog())),
      configureModels: (bot) => (bot === "B" ? new Promise<ModelPreferences>((resolve) => { saveB = resolve; }) : Promise.resolve(settings({ botId: bot }))),
    });
    const root = document.createElement("div");
    document.body.append(root);
    const session = new SessionSettings(root);
    session.sync("B", "one");
    void session.open("B", "one");
    await flush();
    void session.save({ model: "haiku" });
    session.sync("C", "two");
    await session.open("C", "two");
    await flush();
    // Every one of B's catalog calls (one per engine) answers late, so B's load gets past its Promise.all.
    expect(catalogB).toHaveLength(2);
    for (const answer of catalogB) answer({ status: "ready", message: "", models: [{ id: "only-b", name: "Only B", isDefault: true, efforts: null }] });
    saveB(settings({ botId: "B", model: "haiku" }));
    await flush();
    // Any redraw (here: opening the other workers' row) draws what C's popover holds.
    root.querySelector<HTMLButtonElement>(".session-more-toggle")!.click();
    const model = root.querySelector<HTMLSelectElement>('[data-field="claude.head.model"]')!;
    expect([...model.options].map((o) => o.value)).toEqual(["", "opus", "sonnet"]);
    expect(model.value).toBe("");
  });

  it("an answered question draws no Other line even when the caller passes a words handler", () => {
    const list = fallbackChoices([option("Now"), option("Later")], 0, null, () => {}, () => {});
    expect(list.querySelector(".question-other")).toBeNull();
    expect(fallbackChoices([option("Now")], null, "typed", () => {}, () => {}).querySelector(".question-other")).toBeNull();
    expect(fallbackChoices([option("Now")], null, null, () => {}, () => {}).querySelector(".question-other")).not.toBeNull();
  });

  it("an empty reactions list is not 'has-reactions'", () => {
    const base = message({ choices: null, reactionEnabled: true, open: false });
    expect(messageElement({ ...base, reactions: [] }, {}).querySelector(".reactions")?.classList.contains("has-reactions")).toBe(false);
  });

});

it("shares the per-bot graphic mode save with the slash command and never sends it", async () => {
  setLanguage("zh-Hant");
  const send = vi.fn(async () => {});
  const { writes } = host({ send });
  const composer = new Composer(document.body);
  const state = fake<ChatState>({ botID: "B", botName: "B", placeholder: "", pendingFiles: [], replyingTo: null, graphicMode: false });
  const style = document.createElement("style");
  style.textContent = readChatCss();
  document.head.append(style);
  try {
    composer.update(state);
    const toggle = document.querySelector<HTMLButtonElement>(".graphic-mode")!;
    expect(toggle.title).toBe("圖文模式：關 · 點一下開啟\n只套用這個 bot · 也可輸入 /show-me-only-chart");
    expect(getComputedStyle(toggle).display).toBe("inline-flex");
    const knob = toggle.querySelector(".graphic-switch")!;
    expect(getComputedStyle(knob).opacity).toBe("0.8");
    composer.setText("Keep this draft");
    toggle.click();
    toggle.click();
    expect(writes).toEqual([{ graphicMode: true }]);
    await flush();
    expect(composer.text).toBe("Keep this draft");
    composer.setText("");
    // The save can be accepted before the batched chat snapshot arrives.
    expect(getComputedStyle(knob).opacity).toBe("1");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    composer.view.dispatch({ changes: { from: 0, insert: "/sh" }, selection: { anchor: 3 } });
    expect(document.querySelector(".mention-list.slash")?.textContent).toContain("目前：開");
    composer.setText("/show-me-only-chart");
    composer.submit();
    await flush();
    expect(writes).toEqual([{ graphicMode: true }, { graphicMode: false }]);
    expect(composer.text).toBe("");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    composer.update({ ...state, graphicMode: undefined });
    expect(toggle.disabled).toBe(true);
    expect(toggle.title).toContain("html_render");
    composer.setText("/show-me-only-chart");
    composer.submit();
    expect(send).not.toHaveBeenCalled();
    expect(writes).toHaveLength(2);
  } finally { style.remove(); composer.view.destroy(); }
});

it("draws the stored graphic divider and reply mark on the notes board", () => {
  setLanguage("zh-Hant");
  const divider = messageElement(message({ role: "divider", graphicMode: true }), {});
  expect(divider.querySelector(".label")?.textContent).toBe("圖文模式已開啟 · 只套用這個 bot");
  const off = messageElement(message({ role: "divider", graphicMode: false }), {});
  expect(off.querySelector(".label.off")?.textContent).toBe("圖文模式已關閉");
  const row = messageElement(message({ sourceAuthor: "Author", graphicMode: true }), {}, "B", true);
  expect(row.querySelector(".note-name + [title='圖文模式回覆'] svg")).not.toBeNull();
});

it("keeps a graphic mode acknowledgement in its chat and rejects a mismatched bot response", async () => {
  let accept!: (result: ModelPreferences) => void;
  const send = vi.fn(async () => {});
  host({ send, configureModels: bot => bot === "B" ? new Promise<ModelPreferences>(resolve => { accept = resolve; }) : Promise.resolve(settings({ graphicMode: true })) });
  const composer = new Composer(document.body);
  const state = fake<ChatState>({ botID: "B", botName: "B", placeholder: "", pendingFiles: [], replyingTo: null, graphicMode: false });
  try {
    composer.update(state);
    const button = document.querySelector<HTMLButtonElement>(".graphic-mode")!;
    button.click();
    composer.update({ ...state, botID: "C", botName: "C" });
    accept(settings({ graphicMode: true }));
    await flush();
    expect(button.getAttribute("aria-pressed")).toBe("false");
    composer.setText("/show-me-only-chart");
    composer.submit();
    await flush();
    expect(composer.text).toBe("/show-me-only-chart");
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(send).not.toHaveBeenCalled();
  } finally { composer.view.destroy(); }
});

it("lets a blocked graphic mode be turned off, says why it cannot turn on, and reports a failed switch as a switch", async () => {
  setLanguage("zh-Hant");
  const send = vi.fn(async () => {});
  const writes: ModelChange[] = [];
  let fail = false;
  host({ send, configureModels: async (_bot, change) => {
    if (fail) throw new Error("boom");
    writes.push(change);
    return settings({ graphicMode: change.graphicMode });
  } });
  const composer = new Composer(document.body);
  const state = fake<ChatState>({ botID: "B", botName: "B", placeholder: "", pendingFiles: [], replyingTo: null, graphicMode: true, graphicModeBlocked: "unsupported" });
  const status = () => document.querySelector(".composer-submission-status")?.textContent;
  const blocked = "無法使用圖文模式：這個 bot 的引擎工作階段沒有 html_render";
  try {
    composer.update(state);
    const toggle = document.querySelector<HTMLButtonElement>(".graphic-mode")!;
    expect(toggle.disabled).toBe(false);
    expect(toggle.title).toContain(blocked);
    toggle.click();
    await flush();
    expect(writes).toEqual([{ graphicMode: false }]);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.disabled).toBe(true);
    expect(toggle.title).toBe(blocked);
    composer.setText("/show-me-only-chart");
    composer.submit();
    await flush();
    expect(writes).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
    expect(status()).toBe(blocked);
    composer.setText("");
    composer.update({ ...state, graphicMode: false, graphicModeBlocked: undefined });
    expect(toggle.disabled).toBe(false);
    fail = true;
    toggle.click();
    await flush();
    expect(status()).toBe("圖文模式未切換：boom");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    setComposerHost(fake<ComposerHost>({ send }));
    composer.update({ ...state, graphicMode: false, graphicModeBlocked: undefined });
    expect(toggle.disabled).toBe(true);
    expect(toggle.title).toBe("這個視窗無法切換圖文模式");
  } finally { composer.view.destroy(); }
});

it("holds the graphic toggle while its save is pending and keeps a plugin chip in the box", async () => {
  const send = vi.fn(async () => {});
  const { writes } = host({ send });
  const composer = new Composer(document.body);
  const state = fake<ChatState>({ botID: "B", botName: "B", placeholder: "", pendingFiles: [], replyingTo: null, graphicMode: false });
  try {
    composer.update(state);
    const chip = document.createElement("span");
    chip.className = "test-chip";
    composer.addChip({ render: () => chip, serialize: () => "chip words" });
    const toggle = document.querySelector<HTMLButtonElement>(".graphic-mode")!;
    expect(toggle.disabled).toBe(false);
    toggle.click();
    expect(toggle.disabled).toBe(true);
    await flush();
    expect(writes).toEqual([{ graphicMode: true }]);
    expect(toggle.disabled).toBe(false);
    expect(composer.chipsHere()).toHaveLength(1);
    expect(document.querySelector(".test-chip")).toBe(chip);
    expect(send).not.toHaveBeenCalled();
  } finally { composer.view.destroy(); }
});

it("describes graphic mode as favoring visuals, not as one card", () => {
  setLanguage("en");
  expect(slashItemsOf(fake<ChatState>({ botID: "B", graphicMode: false })).find(row => row.name === "show-me-only-chart")?.about)
    .toBe("Toggle graphic mode: replies favor visuals");
  setLanguage("zh-Hant");
  expect(slashItemsOf(fake<ChatState>({ botID: "B", graphicMode: true })).find(row => row.name === "show-me-only-chart")?.about)
    .toBe("切換圖文模式：回覆多用圖表");
});
