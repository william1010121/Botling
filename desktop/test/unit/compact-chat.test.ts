// @vitest-environment jsdom
// Botling 3's compact chat (part B): one-line choices (a click sends; no Submit for one single-choice question; Other as
// one inline input; Skip and Ignore as small icons), the Flat style, reactions and read marks on hover, and the ⚙
// popover beside send (it writes the bot's own settings). The page's actions are recorded by Web/src/bridge.ts.
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sent } from "../../../Web/src/bridge";
import { messageElement } from "../../../Web/src/messages";
import { setLanguage } from "../../../Web/src/i18n";
import { applyChatStyle, chatStyleOf, markLatest } from "../../../Web/src/chat-style";
import { setComposerHost, type ComposerHost, type ModelCatalog, type ModelChange, type ModelPreferences } from "../../../Web/src/composer-host";
import { SessionSettings, effortLevels, sessionRows } from "../../../Web/src/session-settings";
import { readChatCss } from "../../../Web/test/helpers/chat-css";
import { chatState, chatStyleSetting } from "../../src/renderer/payload";
import { COMPOSER_MODEL_KEYS } from "../../src/renderer/chat-frame/composer-model-keys";
import type { BotView } from "../../src/contract";
import type { MessageView, QuestionView } from "../../../Web/src/types";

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

describe("the Flat style", () => {
  it("is on only for chatStyle \"flat\"; anything else (absent, null, bubble, junk) is Bubble", () => {
    expect(["flat", "bubble", null, undefined, "Flat", 3].map(chatStyleOf)).toEqual(["flat", "bubble", "bubble", "bubble", "bubble", "bubble"]);
    applyChatStyle(document.body, "flat");
    expect(document.body.classList.contains("chat-flat")).toBe(true);
    applyChatStyle(document.body, null);
    expect(document.body.classList.contains("chat-flat")).toBe(false);
  });

  it("the app sends it from the pref, flat only (bubble sends nothing, as an older page expects)", () => {
    const bot: BotView = { id: "B", name: "eeg", role: "main", avatar: "square", folder: "/w", phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };
    const chat = { botId: "B", messages: [], running: null, live: [] };
    expect(chatState(bot, chat, new Date(), null, { chatStyle: "flat" }).state.chatStyle).toBe("flat");
    expect(chatState(bot, chat, new Date(), null, { chatStyle: "bubble" }).state.chatStyle).toBeUndefined();
    expect(chatState(bot, chat).state.chatStyle).toBeUndefined();
    expect([{ chatStyle: "flat" }, { chatStyle: "bubble" }, {}, null, undefined, { chatStyle: "x" }].map(chatStyleSetting)).toEqual(["flat", "bubble", "bubble", "bubble", "bubble", "bubble"]);
  });

  it("draws no avatar and no bubble background, and the user's line starts at the left (CSS)", () => {
    const css = readChatCss();
    expect(css).toContain("body.chat-flat .row > .avatar { display: none; }");
    expect(css).toMatch(/body\.chat-flat \.bot-bubble \{[^}]*background: transparent;[^}]*\}/);
    expect(css).toMatch(/body\.chat-flat \.row\.user \{ justify-content: flex-start; \}/);
  });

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
    const css = readChatCss();
    expect(css).toMatch(/\.message-footer > \.reactions:not\(\.has-reactions\) \{[^}]*opacity: 0; pointer-events: none;/);
    expect(css).toMatch(/\.row:not\(\.latest\) \.message-footer > \.seen-marks \{[^}]*opacity: 0; pointer-events: none;/);
    expect(css).toContain(".row:not(.latest):is(:hover, :focus-within) .message-footer > .seen-marks { opacity: 1; pointer-events: auto; }");
    expect(css).toContain(".row:is(:hover, :focus-within) .message-footer > .reactions:not(.has-reactions)");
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
  efforts: { claude: "medium", codex: null, agy: null }, subagentModel: "sonnet", subagentEffort: "high", codexWorkers: null, workerMachine: null, ...extra,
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
    machines: async () => ({ enabled: true, machines: [{ name: "mylinux", trust: "trusted" }, { name: "stale", trust: "asked" }] }),
    openBotSettings: () => { opened.push("full"); },
    send: async () => {},
    ...overrides,
  };
  setComposerHost(value);
  return { writes, opened, value };
}
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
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
      ["claude.head.model", "opus"], ["claude.head.effort", "medium"], ["claude.workers.model", "sonnet"], ["claude.workers.effort", "high"], ["workerMachine", ""]]);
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
    pick(panel().querySelector('[data-field="workerMachine"]')!, "mylinux");
    await flush();
    expect(writes).toEqual([{ model: "sonnet" }, { efforts: { claude: "high" } }, { subagentModel: null }, { subagentEffort: "low" }, { workerMachine: "mylinux" }]);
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

  it("offers a machine only when one is approved (or already set); a set one that is gone stays listed", async () => {
    const none = await popover({ machines: async () => ({ enabled: true, machines: [{ name: "asked-only", trust: "asked" }] }) });
    expect(none.panel().querySelector('[data-field="workerMachine"]')).toBeNull();
    document.body.innerHTML = "";
    const gone = await popover({}, settings({ workerMachine: "old-box" }));
    expect([...gone.panel().querySelectorAll<HTMLOptionElement>('[data-field="workerMachine"] option')].map((o) => o.textContent)).toEqual(["This computer", "mylinux", "old-box (not available)"]);
    expect(gone.panel().querySelector<HTMLSelectElement>('[data-field="workerMachine"]')!.value).toBe("old-box");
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

  it("the chat page's relay lets exactly these fields through, and the full-settings command is routed", () => {
    expect([...COMPOSER_MODEL_KEYS].sort()).toEqual(["agyModel", "agyWorkerEffort", "agyWorkerModel", "codexModel", "codexWorkers", "effort", "efforts", "model", "subagentEffort", "subagentModel", "workerMachine"]);
    const frame = readFileSync(join(__dirname, "../../src/renderer/chat-frame/ChatFrame.tsx"), "utf8");
    expect(frame).toContain('"botSettings"');
    expect(frame).toContain("COMPOSER_MODEL_KEYS.includes(key)");
    expect(readFileSync(join(__dirname, "../../src/renderer/App.tsx"), "utf8")).toContain('(event as CustomEvent).detail === "botSettings"');
  });

  it("styles it as a grid with a model column and an effort column", () => {
    const css = readChatCss();
    expect(css).toMatch(/\.session-grid \{ display: grid; grid-template-columns: 64px minmax\(0, 1fr\) 96px;/);
    expect(css).toContain(".session-open[hidden] { display: none; }");
  });
});
afterEach(() => vi.restoreAllMocks());
