// /discuss, the renderer half: the app's own / row (only under a project bot), the @ menu leaving a room out, running it (select the
// returned room), and the leave dialog (keep or delete the room's files; an ordinary sub bot's dialog is untouched). Pure logic and
// static markup: nothing opens a window.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MAINTAINER_BOT_ID, type BotView, type PluginsView, type WaitingView } from "../../src/contract";
import { RequestFailed } from "../../src/renderer/client";
import { canDiscuss, closeDialogProps, closeSubBotRoom, confirmClose, DISCUSS_COMMAND, isDiscussPick, runDiscuss, runIfDiscuss } from "../../src/renderer/discuss";
import { CloseDialogBody, DiscussionClose } from "../../src/renderer/DiscussionDialog";
import { discussWords } from "../../src/renderer/discuss-text";
import { SubBotPicker } from "../../src/renderer/SubBotNav";
import { chatState, mentionNames } from "../../src/renderer/payload";
import { CloseSubBotDialog } from "../../src/renderer/Rail";
import { headerNav, subBotRow } from "../../src/renderer/sub-bot-nav";

const project: BotView = { id: "P", name: "blog", role: "manager", avatar: "square", folder: "/w", phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };
const main: BotView = { ...project, id: "M", name: "Main bot", role: "main" };
const maintainerById: BotView = { ...project, id: MAINTAINER_BOT_ID, name: "Maintainer" };
const maintainerFlagged: BotView = { ...project, id: "K", name: "Keeper", maintainer: true };
const own: BotView = { ...project, id: "O", name: "news", role: "bot" };
const sub: BotView = { ...project, id: "S", name: "Release", role: "bot", parent: "P", job: "Ship" };
const managerWithParent: BotView = { ...project, id: "MP", name: "Odd", parent: "P" };
const room: BotView = { ...sub, id: "R", name: "Discuss", job: "Talk it through", ephemeral: true };
const chat = { botId: "P", messages: [], running: null, live: [] };
const slashOf = (bot: BotView, over: { lang?: string; plugins?: PluginsView } = {}) => chatState(bot, { ...chat, botId: bot.id }, new Date(), null, over).state.slashCommands ?? [];

describe("who is offered /discuss", () => {
  it("only a project bot: a manager bot with no parent that is not Maintainer", () => {
    expect(canDiscuss(project)).toBe(true);
    expect(canDiscuss(main)).toBe(false);
    expect(canDiscuss(maintainerById)).toBe(false);
    expect(canDiscuss(maintainerFlagged)).toBe(false);
    expect(canDiscuss(own)).toBe(false);
    expect(canDiscuss(sub)).toBe(false);
    expect(canDiscuss(managerWithParent)).toBe(false);
    expect(canDiscuss(room)).toBe(false);
  });
});

describe("the / menu row", () => {
  it("is the app's own command row under a project bot, first, with words in the page's language", () => {
    const row = slashOf(project)[0]!;
    expect(row).toMatchObject({ name: "discuss", command: DISCUSS_COMMAND });
    expect(row.about).toMatch(/throw-away/i);
    const zh = slashOf(project, { lang: "zh-Hant" })[0]!;
    expect(zh).toMatchObject({ name: "discuss", command: DISCUSS_COMMAND });
    expect(zh.about).toMatch(/用完即丟/);
    // Next to the app's /design, which a plugin still brings.
    expect(slashOf(project).map((entry) => entry.name)).toEqual(["discuss", "design"]);
  });
  it("is not there under the main bot, Maintainer, a bot of its own, a sub bot or a room", () => {
    for (const other of [main, maintainerById, maintainerFlagged, own, sub, managerWithParent, room]) {
      expect(slashOf(other).some((entry) => entry.command === DISCUSS_COMMAND || entry.name === "discuss")).toBe(false);
      expect(slashOf(other).map((entry) => entry.name)).toEqual(["design"]);
    }
  });
  it("keeps a plugin's own /discuss, shown with its plugin's name", () => {
    const plugins: PluginsView = {
      plugins: [], broken: [], host: { running: true, problem: null }, secretsProblem: null,
      slash: [{ name: "discuss", about: "Another one", command: "alpha.discuss", plugin: "alpha" }],
    };
    const rows = slashOf(project, { plugins });
    expect(rows[0]).toMatchObject({ name: "discuss", command: DISCUSS_COMMAND });
    expect(rows).toContainEqual({ name: "discuss (alpha)", about: "Another one", command: "alpha.discuss" });
  });
});

describe("what the chat page may ask for", () => {
  it("runs /discuss only when picked in the / menu, by its own id", () => {
    expect(isDiscussPick("slash", DISCUSS_COMMAND)).toBe(true);
    for (const via of ["key", "menu", undefined, null]) expect(isDiscussPick(via, DISCUSS_COMMAND)).toBe(false);
    for (const id of ["alpha.discuss", "discuss", undefined, 3]) expect(isDiscussPick("slash", id)).toBe(false);
  });
});

describe("the @ menu", () => {
  it("leaves a room out, in the short list and the full one", () => {
    const other: BotView = { ...own, id: "O2", name: "deployer" };
    const result = mentionNames(project, [main, project, room, other]);
    expect(result.mentions).toEqual(["Main bot"]);
    expect(result.allMentions).toEqual(["Main bot", "deployer"]);
  });
  it("does not let a room's name make another bot's name read as a path", () => {
    const twin: BotView = { ...sub, id: "S2", name: "Discuss" };
    expect(mentionNames(own, [project, own, room, twin]).allMentions).toEqual(["blog", "Discuss"]);
  });
});

const fakes = (bots: BotView[], shown: string, request: (command: unknown) => Promise<unknown>, language?: "en" | "zh-Hant") => {
  const view = { bots, chat: { botId: shown } as { botId: string } | null, ...(language ? { settings: { effectiveLanguage: language } } : {}) };
  const select = vi.fn(async (id: string) => { view.chat = { botId: id }; });
  return { client: { request: vi.fn(request) } as never, store: { getView: () => view, select } as never, select, view };
};

describe("running /discuss", () => {
  it("asks for a room under the project bot and shows the one it gets", async () => {
    const f = fakes([project], "P", async () => ({ subBotId: "R" }));
    const onError = vi.fn();
    await runDiscuss(f.client, f.store, "P", onError);
    expect((f.client as { request: ReturnType<typeof vi.fn> }).request).toHaveBeenCalledWith({ type: "subbot.discuss", botId: "P" });
    expect(f.select).toHaveBeenCalledWith("R");
    expect(onError).not.toHaveBeenCalled();
  });
  it("asks nothing for any bot that is not a project bot, or one that is gone", async () => {
    for (const other of [main, maintainerById, maintainerFlagged, own, sub, managerWithParent, room]) {
      const f = fakes([other], other.id, async () => ({ subBotId: "R" }));
      await runDiscuss(f.client, f.store, other.id, vi.fn());
      expect((f.client as { request: ReturnType<typeof vi.fn> }).request).not.toHaveBeenCalled();
      expect(f.select).not.toHaveBeenCalled();
    }
    const gone = fakes([project], "P", async () => ({ subBotId: "R" }));
    await runDiscuss(gone.client, gone.store, "NOPE", vi.fn());
    expect((gone.client as { request: ReturnType<typeof vi.fn> }).request).not.toHaveBeenCalled();
  });
  it("shows a refusal through the app's error path, selects nothing, and can be tried again", async () => {
    const failure = new RequestFailed({ code: "forbidden", message: "A discussion room belongs to a project bot." });
    let calls = 0;
    const f = fakes([project], "P", async () => { calls++; if (calls === 1) throw failure; return { subBotId: "R" }; });
    const onError = vi.fn();
    await runDiscuss(f.client, f.store, "P", onError);
    expect(onError).toHaveBeenCalledWith(failure);
    expect(f.select).not.toHaveBeenCalled();
    await runDiscuss(f.client, f.store, "P", onError);
    expect(f.select).toHaveBeenCalledWith("R");
  });
  it("makes one room for a double pick", async () => {
    let release: (value: unknown) => void = () => {};
    const f = fakes([project], "P", () => new Promise((resolve) => { release = resolve; }));
    const first = runDiscuss(f.client, f.store, "P", vi.fn());
    const second = runDiscuss(f.client, f.store, "P", vi.fn());
    release({ subBotId: "R" });
    await Promise.all([first, second]);
    expect((f.client as { request: ReturnType<typeof vi.fn> }).request).toHaveBeenCalledTimes(1);
    expect(f.select).toHaveBeenCalledTimes(1);
  });
  it("does not pull you into the room when you have gone to another bot while it was made", async () => {
    const f = fakes([project, own], "P", async () => { f.view.chat = { botId: "O" }; return { subBotId: "R" }; });
    await runDiscuss(f.client, f.store, "P", vi.fn());
    expect(f.select).not.toHaveBeenCalled();
  });
});

const walk = (node: ReactNode, found: ReactElement<Record<string, unknown>>[] = []): ReactElement<Record<string, unknown>>[] => {
  if (Array.isArray(node)) node.forEach((child) => walk(child, found));
  else if (isValidElement<Record<string, unknown>>(node)) { found.push(node); walk(node.props.children as ReactNode, found); }
  return found;
};
const choice = (tree: ReactNode, name: string) => walk(tree).find((element) => element.type === "button" && element.props["data-choice"] === name);

describe("leaving a room", () => {
  it("shows three choices: cancel, keep the files and close, delete the files and close", () => {
    const calls: unknown[][] = [];
    const tree = DiscussionClose({ name: "Discuss", lang: null, onConfirm: (...args) => calls.push(["confirm", ...args]), onCancel: () => calls.push(["cancel"]) });
    expect(walk(tree).filter((element) => element.type === "button").map((element) => element.props["data-choice"])).toEqual(["cancel", "keep", "delete"]);
    (choice(tree, "cancel")!.props.onClick as () => void)();
    (choice(tree, "keep")!.props.onClick as () => void)();
    (choice(tree, "delete")!.props.onClick as () => void)();
    expect(calls).toEqual([["cancel"], ["confirm", false], ["confirm", true]]);
  });
  it("says in the body paragraph, in both languages, that the conversation stays and what goes with the files", () => {
    for (const [lang, stays, goes] of [["en", /conversation[^.]*stays/i, ["routines", "artifacts", "attachments"]], ["zh-Hant", /對話[^。]*保留/, ["排程", "成品", "附件"]]] as const) {
      const body = walk(DiscussionClose({ name: "Discuss", lang, onConfirm() {}, onCancel() {} })).find((element) => element.props.id === "close-sub-bot-message")!;
      const text = renderToStaticMarkup(body);
      expect(text).toMatch(stays);
      for (const word of goes) expect(text).toContain(word);
      expect(text).not.toContain("title=");
      const markup = renderToStaticMarkup(createElement("div", null, DiscussionClose({ name: "Discuss", lang, onConfirm() {}, onCancel() {} })));
      expect(markup.match(/<svg/g)).toHaveLength(3);
      expect(markup.match(/ title="/g)?.length).toBeGreaterThanOrEqual(3);
      // The tooltips of keep and delete name the same files; Delete also says the conversation stays.
      const words = discussWords(lang);
      for (const tip of [words.keepTip, words.deleteTip]) for (const word of goes) expect(tip).toContain(word);
      expect(words.deleteTip).toMatch(stays);
    }
  });
  it("gives Cancel the focus, never Keep or Delete; Keep is the primary button, Delete the destructive one; each has an icon-and-text class", () => {
    const tree = DiscussionClose({ name: "Discuss", lang: null, onConfirm() {}, onCancel() {} });
    expect(choice(tree, "cancel")!.props.autoFocus).toBe(true);
    expect(choice(tree, "keep")!.props.autoFocus).toBeFalsy();
    expect(choice(tree, "delete")!.props.autoFocus).toBeFalsy();
    expect(String(choice(tree, "cancel")!.props.className)).toContain("dialog-cancel");
    expect(String(choice(tree, "keep")!.props.className)).toContain("dialog-primary");
    expect(String(choice(tree, "delete")!.props.className)).toContain("dialog-destructive");
    expect(String(choice(tree, "keep")!.props.className)).not.toContain("dialog-destructive");
    for (const name of ["cancel", "keep", "delete"]) expect(String(choice(tree, name)!.props.className)).toContain("dialog-with-icon");
    const css = readFileSync(join(__dirname, "../../src/renderer/styles/02-new-bot-and-right-panel.css"), "utf8");
    expect(css).toMatch(/\.dialog-buttons button\.dialog-with-icon \{[^}]*display: inline-flex;[^}]*gap: \d+px;/);
  });
  it("draws the page's language: Chinese for zh-Hant, English otherwise", () => {
    const zh = renderToStaticMarkup(createElement(CloseSubBotDialog, { name: "Discuss", ephemeral: true, lang: "zh-Hant", onConfirm() {}, onCancel() {} }));
    expect(zh).toContain(discussWords("zh-Hant").closeTitle("Discuss"));
    expect(zh).toContain("刪除並關閉");
    const en = renderToStaticMarkup(createElement(CloseSubBotDialog, { name: "Discuss", ephemeral: true, onConfirm() {}, onCancel() {} }));
    expect(en).toContain("Delete and close");
    expect(en).not.toContain("刪除並關閉");
    expect(discussWords("zh-Hant").notDeleted).not.toBe(discussWords("en").notDeleted);
  });
  it("an ordinary sub bot's confirm calls onConfirm with no argument (no deleteFiles ever), its cancel cancels, and Cancel has the focus", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const tree = CloseDialogBody({ name: "Client", ephemeral: false, lang: "zh-Hant", onConfirm, onCancel });
    const buttons = walk(tree).filter((element) => element.type === "button");
    expect(buttons).toHaveLength(2);
    // A real click hands the handler its event: the confirm must still call onConfirm with nothing.
    (buttons[1]!.props.onClick as (event: unknown) => void)({ type: "click" });
    expect(onConfirm.mock.calls).toEqual([[]]);
    (buttons[0]!.props.onClick as () => void)();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(buttons[0]!.props.autoFocus).toBe(true);
    expect(renderToStaticMarkup(createElement("div", null, tree))).toContain("go back to the bot that runs them");
  });
  it("is what the sub bot dialog shows for a room; an ordinary sub bot's dialog is exactly as before", () => {
    const ordinary = renderToStaticMarkup(createElement(CloseSubBotDialog, { name: "Client", onConfirm() {}, onCancel() {} }));
    expect(ordinary).not.toContain("data-choice");
    expect(ordinary).toContain("Close the sub bot &quot;Client&quot;?");
    expect(ordinary).toContain("go back to the bot that runs them");
    expect(ordinary).toContain('class="dialog-cancel"');
    expect(ordinary).toContain('class="dialog-destructive"');
    expect(ordinary).toContain(">Close sub bot</button>");
    expect(ordinary.match(/<button/g)).toHaveLength(2);
    const discussion = renderToStaticMarkup(createElement(CloseSubBotDialog, { name: "Discuss", ephemeral: true, onConfirm() {}, onCancel() {} }));
    expect(discussion).toContain('data-choice="keep"');
    expect(discussion).toContain('data-choice="delete"');
    expect(discussion).not.toContain("go back to the bot that runs them");
  });
});

describe("closing a sub bot or a room", () => {
  const closing = (target: BotView, over: { choice?: boolean; shown?: string; reply?: unknown } = {}) => {
    const f = fakes([project, target], over.shown ?? target.id, async () => over.reply ?? { closed: true, parentBotId: "P", returned: 0, stopped: 0 });
    const hooks = { onError: vi.fn(), onNotice: vi.fn() };
    const request = (f.client as { request: ReturnType<typeof vi.fn> }).request;
    return { ...f, ...hooks, request, run: () => closeSubBotRoom(f.client, f.store, target, over.choice, hooks) };
  };
  it("an ordinary sub bot: the old request, with no deleteFiles even when one is passed, then its project bot is shown", async () => {
    const c = closing(sub, { choice: true });
    await c.run();
    expect(c.request.mock.calls[0]![0]).toEqual({ type: "subbot.close", botId: "S" });
    expect(c.select).toHaveBeenCalledWith("P");
    expect(c.onNotice).not.toHaveBeenCalled();
  });
  it("a room kept: deleteFiles false; a room deleted: deleteFiles true", async () => {
    const kept = closing(room, { choice: false });
    await kept.run();
    expect(kept.request.mock.calls[0]![0]).toEqual({ type: "subbot.close", botId: "R", deleteFiles: false });
    expect(kept.select).toHaveBeenCalledWith("P");
    const deleted = closing(room, { choice: true, reply: { closed: true, parentBotId: "P", returned: 0, stopped: 0, filesDeleted: true } });
    await deleted.run();
    expect(deleted.request.mock.calls[0]![0]).toEqual({ type: "subbot.close", botId: "R", deleteFiles: true });
    expect(deleted.onNotice).not.toHaveBeenCalled();
  });
  it("says so when some files could not be deleted, but the room is closed and the project bot shown", async () => {
    const c = closing(room, { choice: true, reply: { closed: true, parentBotId: "P", returned: 0, stopped: 0, filesDeleted: false } });
    await c.run();
    expect(c.onNotice).toHaveBeenCalledTimes(1);
    expect(c.select).toHaveBeenCalledWith("P");
  });
  it("a room closed with no choice given is kept, never deleted", async () => {
    const c = closing(room, {});
    await c.run();
    expect(c.request.mock.calls[0]![0]).toEqual({ type: "subbot.close", botId: "R", deleteFiles: false });
  });
  it("keeping a room says nothing about files: no notice when the core returns no filesDeleted; an ordinary sub bot never gets one", async () => {
    const kept = closing(room, { choice: false });
    await kept.run();
    expect(kept.onNotice).not.toHaveBeenCalled();
    const plain = closing(sub, { reply: { closed: true, parentBotId: "P", returned: 0, stopped: 0, filesDeleted: false } });
    await plain.run();
    expect(plain.onNotice).not.toHaveBeenCalled();
  });
  it("the notice has words, in the page's language", async () => {
    for (const lang of ["en", "zh-Hant"] as const) {
      const f = fakes([project, room], "R", async () => ({ closed: true, parentBotId: "P", returned: 0, stopped: 0, filesDeleted: false }));
      const onNotice = vi.fn();
      await closeSubBotRoom(f.client, f.store, room, true, { onError: vi.fn(), onNotice }, lang);
      expect(onNotice).toHaveBeenCalledWith(discussWords(lang).notDeleted);
      expect(discussWords(lang).notDeleted.length).toBeGreaterThan(10);
    }
    expect(discussWords("zh-Hant").notDeleted).toMatch(/[\u4e00-\u9fff]/);
    expect(discussWords("en").notDeleted).not.toMatch(/[\u4e00-\u9fff]/);
  });
  it("shows the project bot also when you went into the room while it was closing", async () => {
    const f = fakes([project, room], "O", async () => { f.view.chat = { botId: "R" }; return { closed: true, parentBotId: "P", returned: 0, stopped: 0 }; });
    await closeSubBotRoom(f.client, f.store, room, false, { onError: vi.fn(), onNotice: vi.fn() });
    expect(f.select).toHaveBeenCalledWith("P");
  });
  it("shows a refusal through the error path and selects nothing", async () => {
    const failure = new RequestFailed({ code: "bad_request", message: "Only a discussion room can have its files deleted." });
    const f = fakes([project, sub], "S", async () => { throw failure; });
    const hooks = { onError: vi.fn(), onNotice: vi.fn() };
    await closeSubBotRoom(f.client, f.store, sub, true, hooks);
    expect(hooks.onError).toHaveBeenCalledWith(failure);
    expect(f.select).not.toHaveBeenCalled();
  });
  it("leaves your place alone when you were looking at another bot", async () => {
    const c = closing(room, { choice: false, shown: "O" });
    await c.run();
    expect(c.select).not.toHaveBeenCalled();
  });
});

describe("the room in the header", () => {
  it("shows as an ordinary sub bot: the breadcrumb from its project bot, with the room in the menu rows", () => {
    const none: WaitingView = { items: [], doing: {} };
    const nav = headerNav(room, [project, room], none, Date.now());
    expect(nav.kind).toBe("crumb");
    if (nav.kind === "crumb") {
      expect(nav.parent.id).toBe("P");
      expect(nav.current).toMatchObject({ id: "R", name: "Discuss" });
      expect(nav.rows.map((row) => row.id)).toEqual(["R"]);
    }
    expect(headerNav(project, [project, room], none, Date.now()).kind).toBe("subBots");
  });
});

describe("the app page's wiring", () => {
  it("the close dialog is given the room flag, the page's language, and cancel and confirm as they are", () => {
    const cancel = vi.fn();
    const confirm = vi.fn();
    const props = closeDialogProps(room, "zh-Hant", cancel, confirm);
    expect(props).toMatchObject({ name: "Discuss", ephemeral: true, lang: "zh-Hant" });
    props.onConfirm(true); props.onConfirm(false); props.onCancel();
    expect(confirm.mock.calls).toEqual([[true], [false]]);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(closeDialogProps(sub, undefined, cancel, confirm)).toMatchObject({ ephemeral: false, lang: null });
  });
  it("confirming closes the dialog, clears the error, passes the choice and language on, and hears the notice and a refusal", async () => {
    const order: string[] = [];
    const f = fakes([project, room], "R", async (command) => { order.push(`request ${JSON.stringify(command)}`); return { closed: true, parentBotId: "P", returned: 0, stopped: 0, filesDeleted: false }; }, "zh-Hant");
    const setError = vi.fn((text: string | null) => { order.push(`error ${text}`); });
    await confirmClose(room, true, { client: f.client, store: f.store, fail: vi.fn(), setError, closeDialog: () => order.push("dialog gone") });
    expect(order).toEqual(["dialog gone", "error null", `request ${JSON.stringify({ type: "subbot.close", botId: "R", deleteFiles: true })}`, `error ${discussWords("zh-Hant").notDeleted}`]);
    const failure = new RequestFailed({ code: "bad_request", message: "no" });
    const g = fakes([project, sub], "S", async () => { throw failure; });
    const fail = vi.fn();
    await confirmClose(sub, undefined, { client: g.client, store: g.store, fail, setError: vi.fn(), closeDialog() {} });
    expect(fail).toHaveBeenCalledWith(failure);
    expect((g.client as { request: ReturnType<typeof vi.fn> }).request.mock.calls[0]![0]).toEqual({ type: "subbot.close", botId: "S" });
  });
  it("the chat page's command runs /discuss in the chat shown, and lets every other command through", async () => {
    const f = fakes([project], "P", async () => ({ subBotId: "R" }));
    const onError = vi.fn();
    expect(runIfDiscuss("slash", DISCUSS_COMMAND, "P", f.client, f.store, onError)).toBe(true);
    await vi.waitFor(() => expect(f.select).toHaveBeenCalledWith("R"));
    expect((f.client as { request: ReturnType<typeof vi.fn> }).request).toHaveBeenCalledWith({ type: "subbot.discuss", botId: "P" });
    // Handled, but nothing runs, when no chat is shown.
    const g = fakes([project], "P", async () => ({ subBotId: "R" }));
    expect(runIfDiscuss("slash", DISCUSS_COMMAND, undefined, g.client, g.store, onError)).toBe(true);
    expect((g.client as { request: ReturnType<typeof vi.fn> }).request).not.toHaveBeenCalled();
    for (const [via, id] of [["key", DISCUSS_COMMAND], ["menu", DISCUSS_COMMAND], ["slash", "alpha.discuss"]] as const) {
      const h = fakes([project], "P", async () => ({ subBotId: "R" }));
      expect(runIfDiscuss(via, id, "P", h.client, h.store, onError)).toBe(false);
      expect((h.client as { request: ReturnType<typeof vi.fn> }).request).not.toHaveBeenCalled();
    }
  });
  it("the breadcrumb menu says Leave for a room and Archive for any other sub bot", () => {
    expect(subBotRow(room, { items: [], doing: {} }, 0).ephemeral).toBe(true);
    expect(subBotRow(sub, { items: [], doing: {} }, 0)).not.toHaveProperty("ephemeral");
    const none: WaitingView = { items: [], doing: {} };
    const menu = (current: BotView) => renderToStaticMarkup(createElement(SubBotPicker, { rows: [subBotRow(current, none, 0)], currentId: current.id, parent: project, onOpen() {}, onClose() {}, onArchive() {} }));
    expect(menu(room)).toContain("Leave Discuss…");
    expect(menu(room)).not.toContain("Archive Discuss…");
    expect(menu(sub)).toContain("Archive Release…");
    expect(menu(sub)).not.toContain("Leave Release…");
  });
});

describe("the app page uses them", () => {
  const source = (file: string) => readFileSync(join(__dirname, "../../src/renderer", file), "utf8");
  it("App.tsx gives the dialog closeDialogProps and confirms through confirmClose", () => {
    const app = source("App.tsx");
    expect(app).toContain("<CloseSubBotDialog {...closeDialogProps(closingSubBot, view.settings?.effectiveLanguage, () => setClosingSubBot(null), (deleteFiles) => closeSubBot(closingSubBot, deleteFiles))} />");
    expect(app).toContain("void confirmClose(target, deleteFiles, { client, store, fail, setError, closeDialog: () => setClosingSubBot(null) });");
  });
  it("ChatFrame.tsx asks runIfDiscuss before the plugin commands' offered check", () => {
    const frame = source("chat-frame/ChatFrame.tsx");
    const at = frame.indexOf("if (runIfDiscuss(via, action.id, chat?.botId, client, store, onError)) return;");
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(frame.indexOf("!offered(current, action.id, via, menu)"));
  });
});
