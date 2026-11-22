// /discuss, the renderer half: the app's own / row (only under a project bot), the @ menu leaving a room out, running it (select the
// returned room), and the leave dialog (keep or delete the room's files; an ordinary sub bot's dialog is untouched). Pure logic and
// static markup: nothing opens a window.
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MAINTAINER_BOT_ID, type BotView, type PluginsView, type WaitingView } from "../../src/contract";
import { RequestFailed } from "../../src/renderer/client";
import { canDiscuss, closeSubBotRoom, DISCUSS_COMMAND, isDiscussPick, runDiscuss } from "../../src/renderer/discuss";
import { DiscussionClose } from "../../src/renderer/DiscussionDialog";
import { chatState, mentionNames } from "../../src/renderer/payload";
import { CloseSubBotDialog } from "../../src/renderer/Rail";
import { headerNav } from "../../src/renderer/sub-bot-nav";

const project: BotView = { id: "P", name: "blog", role: "manager", avatar: "square", folder: "/w", phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };
const main: BotView = { ...project, id: "M", name: "Main bot", role: "main" };
const maintainerById: BotView = { ...project, id: MAINTAINER_BOT_ID, name: "Maintainer" };
const maintainerFlagged: BotView = { ...project, id: "K", name: "Keeper", maintainer: true };
const own: BotView = { ...project, id: "O", name: "news", role: "bot" };
const sub: BotView = { ...project, id: "S", name: "Release", role: "bot", parent: "P", job: "Ship" };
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
    for (const other of [main, maintainerById, maintainerFlagged, own, sub, room]) {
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

const fakes = (bots: BotView[], shown: string, request: (command: unknown) => Promise<unknown>) => {
  const view = { bots, chat: { botId: shown } as { botId: string } | null };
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
    for (const other of [main, maintainerById, maintainerFlagged, own, sub, room]) {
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
  it("says in both languages that the conversation stays, and each button has an icon and a tooltip", () => {
    for (const [lang, stays] of [["en", /conversation[^.]*stays/i], ["zh-Hant", /對話[^。]*保留/]] as const) {
      const markup = renderToStaticMarkup(createElement("div", null, DiscussionClose({ name: "Discuss", lang, onConfirm() {}, onCancel() {} })));
      expect(markup).toMatch(stays);
      expect(markup.match(/<svg/g)).toHaveLength(3);
      expect(markup.match(/ title="/g)?.length).toBeGreaterThanOrEqual(3);
    }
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
