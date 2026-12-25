// @vitest-environment jsdom
// A ticket step's small report floating over the window: the pane's report icon opens it, Escape or a press outside closes
// it, it walks the ticket's parts in order, and "bring into chat" adds to the input box without sending.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as bridge from "../../../Web/src/bridge";
import { commandCard, liveCardCount } from "../../../Web/src/components";
import { showExcerpt } from "../../../Web/src/excerpt";
import { setComposerHost, type ComposerHost, type ModelPreferences } from "../../../Web/src/composer-host";
import { setLanguage } from "../../../Web/src/i18n";
import { TicketPanel } from "../../../Web/src/tickets";
import type { ChatState } from "../../../Web/src/types";
import { PROTOCOL_VERSION, RequestEnvelope, type BotView, type MessageView, type ResultOf } from "../../src/contract";
import { EDITOR_CHANNEL, editorMessageAllowed } from "../../src/editor-host-wire";
import { forwardFrameEscape, forwardReportHeight } from "../../src/main/frame-escape";
import { editorBridge } from "../../src/preload/editor-bridge";
import { ChatFrame } from "../../src/renderer/chat-frame/ChatFrame";
import { composerBarMessage } from "../../src/renderer/ComposerBar";
import { floatChatMessage } from "../../src/renderer/FloatingChat";
import type { FrameMessage, ShellMessage } from "../../src/renderer/chat-frame/protocol";
import { Client } from "../../src/renderer/client";
import { WorkspaceStore } from "../../src/renderer/store";
import { repeatsOpening, stepMessages } from "../../src/renderer/ticket-report";
import { FRAME_ESCAPE, REPORT_HEIGHT } from "../../src/renderer/TicketReport";
import { drainMicrotasks } from "../helpers/wait-c";
import { fake } from "../helpers/typed-fakes";
import { botlingPage, webkitBridge } from "../helpers/private-access";

const toShell = vi.hoisted(() => vi.fn((_message: unknown) => true));
vi.mock("../../src/renderer/chat-frame/transport", async (original) => ({
  ...await original<typeof import("../../src/renderer/chat-frame/transport")>(), toShell, nativeChat: false,
}));
vi.mock("../../src/renderer/ComposerBar", async (original) => ({
  ...await original<typeof import("../../src/renderer/ComposerBar")>(), composerBarMessage: vi.fn(),
}));
vi.mock("../../src/renderer/FloatingChat", async (original) => ({
  ...await original<typeof import("../../src/renderer/FloatingChat")>(), floatChatMessage: vi.fn(), resendFloatChrome: vi.fn(),
}));
vi.mock("../../src/renderer/report-opener", async (original) => ({
  ...await original<typeof import("../../src/renderer/report-opener")>(), setReportOpener: vi.fn(() => () => {}),
}));

const tickets = {
  target: null, picked: false,
  items: [{
    id: "T-02", title: "Method B", state: "done", parent: null, conclusion: "Shrink 0.8.", replies: ["r9"], open: [],
    report: "file:///p/T-02/report.md",
    parts: [
      { id: "T-03", title: "B-1", conclusion: "Direction is off.", replies: ["r1", "r2"], report: "file:///p/T-03/report.md" },
      { id: "T-04", title: "Confidence weights", conclusion: "Worse on all five.", replies: ["r3"], report: null },
    ],
  }, {
    id: "T-05", title: "Another", state: "open", parent: null, conclusion: null, replies: [], open: [], report: null, parts: [],
  }],
};
const bot = { id: "project", name: "Project", role: "manager", avatar: "square", folder: "/work", phase: "awake", working: false,
  approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [], tickets } as unknown as BotView;
const line = (id: string, role: "user" | "bot", text: string): MessageView => ({ id, role, text, time: "2026-12-20T08:00:00.000Z" });
// The chat holds only its newest lines: r1 and r2 are read from history.
const older = [line("u1", "user", "How did B-1 go?"), line("r1", "bot", "Direction is off."), line("r2", "bot", "Second look.")];
const held = [line("u3", "user", "Weights?"), line("r3", "bot", "| fold | score |\n|---|---|\n| 1 | 70 |")];
const page = (url: string) => `botling-card://page/${url.split("/").at(-2)}`;

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
  delete botlingPage().botling;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

/** The chat host over the native surface, as the app window runs it. */
async function mount(failure?: string, runs: object[] = []) {
  const down: ShellMessage[] = [];
  const listeners = new Map<string, (event: unknown, value: unknown) => void>();
  const stamp = { surfaceId: "surface", documentGeneration: "document" };
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(window, "botling", { configurable: true, value: { editorHost: editorBridge({
    on: (channel: string, listener: (event: unknown, value: unknown) => void) => listeners.set(channel, listener),
    send: (channel: string, packet: { message: ShellMessage }) => { if (channel === EDITOR_CHANNEL.down) down.push(packet.message); },
  } as unknown as Parameters<typeof editorBridge>[0], "shell") } });
  const store = new WorkspaceStore(async (): Promise<ResultOf<"chat.snapshot">> => ({
    epoch: "test", seq: 0, bots: [bot], imported: null, components: {},
    plugins: { plugins: [], broken: [], host: { running: false, problem: null }, secretsProblem: null },
    chat: { botId: bot.id, messages: held, history: { hasMore: true, older: older.length }, running: null, live: [], runs: runs as never, heads: null },
  }));
  await store.select(bot.id);
  let respond: (message: unknown) => void = () => {};
  const opened: { url: string; reveal?: boolean }[] = [];
  const history: { before: string; until: string | undefined }[] = [];
  const commands: string[] = [];
  const client = new Client({ protocol: PROTOCOL_VERSION, subscribe(fn) { respond = fn; return () => {}; },
    post(envelope) {
      const { id, cmd } = RequestEnvelope.parse(envelope);
      commands.push(cmd.type);
      let result: unknown = { specs: [] };
      // What the pane's watch answers: one chart pinned to T-02.
      if (cmd.type === "tickets.pane") result = { needsApproval: null, cards: [{ key: "T-02", messageId: "r3", renderId: "1".repeat(64), rev: "a" }] };
      if (cmd.type === "chat.history") {
        history.push({ before: cmd.before, until: cmd.until });
        result = { messages: older, hasMore: false, older: 0 };
      }
      if (cmd.type === "link.open") {
        expect(cmd).toMatchObject({ report: true, source: "user", botId: bot.id });
        opened.push({ url: cmd.url, ...(cmd.reveal ? { reveal: true } : {}) });
        result = cmd.reveal ? { opened: true } : { opened: true, previewURL: page(cmd.url) };
      }
      queueMicrotask(() => respond(failure && cmd.type === "link.open"
        ? { v: PROTOCOL_VERSION, id, ok: false, error: { code: "internal", message: failure } }
        : { v: PROTOCOL_VERSION, id, ok: true, result }));
    } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const flush = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };
  await act(async () => root.render(createElement(ChatFrame, { client, store, onError: (error: unknown) => { throw error; }, onSent() {}, onAsk() {} })));
  await act(async () => { listeners.get(EDITOR_CHANNEL.bound)!({}, stamp); await flush(); });
  cleanup = () => act(async () => root.unmount());
  const send = (data: unknown) => act(async () => { listeners.get(EDITOR_CHANNEL.shell)!({}, { stamp, message: data as FrameMessage }); await flush(); });
  const dialog = () => document.querySelector<HTMLDialogElement>("dialog.ticket-report");
  return {
    down, opened, history, dialog, commands, send, store,
    /** The chat page embedded for a step's replies: what it was sent once it said it was up, and a way to speak as it. */
    async excerpt() {
      const inner = dialog()!.querySelector<HTMLIFrameElement>("iframe.passive-parent-chat")!;
      const sent: ShellMessage[] = [];
      vi.spyOn(inner.contentWindow!, "postMessage").mockImplementation(((message: ShellMessage) => { sent.push(message); }) as Window["postMessage"]);
      const say = (data: unknown) => act(async () => {
        window.dispatchEvent(new MessageEvent("message", { data, source: inner.contentWindow, origin: "botling-chat://chat" }));
        await flush();
      });
      await say({ botling: "action", action: { type: "ready" } });
      await act(async () => { await drainMicrotasks(); });
      return { sent, say, state: () => sent.findLast(message => message.botling === "state")?.state };
    },
    open: (step: string, linkSource = "user") => send({ botling: "action", linkSource, action: { type: "openTicketStep", ticket: "T-02", step } }),
    button: (label: string) => dialog()!.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`),
    press: (element: Element) => act(async () => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })); await flush(); }),
    frame: () => dialog()?.querySelector("iframe"),
  };
}

describe("the floating small report", () => {
  it("opens on a step from the user's press only, in the report view's sandbox", async () => {
    const view = await mount();
    await view.open("T-03", "component");
    expect(view.dialog()).toBeNull();
    await view.open("T-99");
    expect(view.dialog()).toBeNull();
    await view.open("T-03");
    expect(view.dialog()!.open).toBe(true);
    expect(view.frame()!.getAttribute("src")).toBe(page("file:///p/T-03/report.md"));
    expect(view.frame()!.getAttribute("sandbox")).toBe("allow-scripts");
  });

  it("closes on Escape, from the page and from inside the report's frame", async () => {
    const view = await mount();
    await view.open("T-03");
    await act(async () => { view.dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(view.dialog()).toBeNull();
    await view.open("T-03");
    await act(async () => { window.dispatchEvent(new Event(FRAME_ESCAPE)); });
    expect(view.dialog()).toBeNull();
  });

  it("closes on a press outside the panel, not inside it", async () => {
    const view = await mount();
    await view.open("T-03");
    await view.press(view.dialog()!.querySelector(".ticket-report-panel header")!);
    expect(view.dialog()).not.toBeNull();
    await view.press(view.dialog()!);
    expect(view.dialog()).toBeNull();
  });

  it("walks the parts in order and then the ticket, stopping at both ends", async () => {
    const view = await mount();
    await view.open("T-03");
    expect(view.button("Previous step")!.disabled).toBe(true);
    await view.press(view.button("Next step")!);
    expect(view.dialog()!.textContent).toContain("Confidence weights");
    await view.press(view.button("Next step")!);
    expect(view.frame()!.getAttribute("src")).toBe(page("file:///p/T-02/report.md"));
    expect(view.button("Next step")!.disabled).toBe(true);
    await view.press(view.button("Previous step")!);
    expect(view.dialog()!.textContent).toContain("Confidence weights");
  });

  it("shows a step without a report as its conclusion and its replies, drawn by the chat page, older ones read", async () => {
    const view = await mount();
    await view.open("T-04");
    expect(view.button("Open full size")).toBeNull();
    expect(view.dialog()!.textContent).toContain("Worse on all five.");
    expect(view.opened).toEqual([]);
    expect(view.history).toEqual([]);
    const chat = await view.excerpt();
    expect(chat.state()!.excerpt).toBe(true);
    expect(chat.state()!.messages.map(message => message.id)).toEqual(["u3", "r3"]);
    expect(chat.state()!.messages[0]!.stamp).toBeNull();
    expect(chat.state()!.messages[1]!.stamp).toBeTruthy();
    await chat.say({ botling: "action", action: { type: "excerptHeight", height: 212 } });
    expect(view.dialog()!.querySelector<HTMLElement>(".ticket-report-replies")!.style.height).toBe("212px");
    vi.useFakeTimers();
    await chat.say({ botling: "action", action: { type: "excerptJump", messageID: "r3" } });
    await act(async () => { vi.runAllTimers(); });
    vi.useRealTimers();
    expect(view.dialog()).toBeNull();
    expect(view.down.filter(message => message.botling === "jumpTo").at(-1)).toEqual({ botling: "jumpTo", botID: bot.id, messageID: "r3" });
  });

  it("switches its own step from the chart in a reply it shows, on the user's press and for its ticket only", async () => {
    const view = await mount();
    await view.open("T-04");
    const chat = await view.excerpt();
    expect(chat.state()!.excerptChart).toEqual({ ticket: "T-02", messageId: "r3", renderId: "1".repeat(64) });
    // Still an excerpt to read: nothing of ticket mode but that.
    expect([chat.state()!.ticketMode, chat.state()!.tickets]).toEqual([false, undefined]);
    const ask = (step: string, linkSource = "user", ticket = "T-02") => chat.say({ botling: "action", linkSource, action: { type: "openTicketStep", ticket, step } });
    const count = () => view.dialog()!.querySelector(".ticket-report-count")!.textContent;
    expect(count()).toBe("2／3");
    await ask("T-03", "component");
    await ask("T-05", "user", "T-05");
    await ask("T-99");
    expect(count()).toBe("2／3");
    expect(view.dialog()!.querySelector(".ticket-report-tag")!.textContent).toBe("T-02 · T-04");
    await ask("T-03");
    expect(document.querySelectorAll("dialog.ticket-report")).toHaveLength(1);
    expect(view.dialog()!.querySelector(".ticket-report-tag")!.textContent).toBe("T-02 · T-03");
    expect(count()).toBe("1／3");
  });

  it("moves to a step from a chart as ‹ › do, and stays put on the step it shows", async () => {
    const view = await mount();
    await view.open("T-03");
    await view.press(view.button("Show the messages")!);
    const ask = (chat: { say(data: unknown): Promise<void> }, step: string) =>
      chat.say({ botling: "action", linkSource: "user", action: { type: "openTicketStep", ticket: "T-02", step } });
    const first = await view.excerpt();
    await ask(first, "T-03");
    expect(view.button("Show the report")).not.toBeNull();
    expect(view.dialog()!.querySelector("iframe.passive-parent-chat")).not.toBeNull();
    await ask(first, "T-04");
    expect(view.dialog()!.querySelector(".ticket-report-tag")!.textContent).toBe("T-02 · T-04");
    // Back on T-03 it is the report again, not the replies it was left on.
    await ask(await view.excerpt(), "T-03");
    expect(view.dialog()!.querySelector("iframe.passive-parent-chat")).toBeNull();
    expect(view.frame()!.getAttribute("src")).toBe(page("file:///p/T-03/report.md"));
  });

  it("lets the replies shown to read ask for nothing but what reads", async () => {
    const view = await mount(undefined, [{ turnId: "turn", head: "claude", live: [] }]);
    await view.open("T-04");
    const chat = await view.excerpt();
    vi.mocked(composerBarMessage).mockClear();
    vi.mocked(floatChatMessage).mockClear();
    const action = (type: string, more: object = {}) => ({ botling: "action", linkSource: "user", action: { type, ...more } });
    const acts = [
      { botling: "stop" }, { botling: "composerBarAsk" }, { botling: "floatDrag" },
      action("setReaction", { messageID: "r3", emoji: "👍", present: true }),
      action("componentSave", { messageID: "r3", index: 0, data: "{}" }),
      action("componentCommand", { messageID: "r3", index: 0, command: "ls", folder: "" }),
      action("componentDetail", { requestID: 1, name: "todo", folder: "", values: {} }),
      action("runCommand", { id: "pin.add", via: "menu", menu: "message/context", messageID: "r3" }),
      action("command", { id: "pin.add" }),
      action("hostCall", { plugin: "botling.board", method: "pin", callID: 1 }),
      action("dragFile", { url: "file:///p/a.png" }),
      action("openSubagent", { id: "worker" }),
      action("send", { text: "hello" }),
      action("ticketPane", { do: "unfile", reply: "r3" }),
      // Its own ticket's steps are the one thing it may ask to see (below).
      action("openTicketStep", { ticket: "T-05", step: "T-05" }),
      action("openTicketStep", { ticket: "T-02", step: "T-99" }),
    ];
    const before = { commands: view.commands.length, chat: view.store.getChatView(), sent: view.down.length };
    for (const act of acts) await chat.say(act);
    expect(view.commands.slice(before.commands)).toEqual([]);
    expect(view.store.getChatView()).toBe(before.chat);
    expect(view.down.length).toBe(before.sent);
    expect(document.querySelectorAll("dialog.ticket-report")).toHaveLength(1);
    expect(composerBarMessage).not.toHaveBeenCalled();
    expect(floatChatMessage).not.toHaveBeenCalled();
    // The chat itself takes the same presses.
    await view.send(acts[0]);
    await view.send(acts[3]);
    expect(view.commands.slice(before.commands)).toEqual(["turn.stop", "chat.react"]);
    // What reads still goes through.
    await chat.say({ botling: "page", id: 1, html: "<p>card</p>" });
    await chat.say(action("openReport", { url: "file:///p/T-03/report.md" }));
    expect(view.commands.slice(before.commands + 2)).toEqual(["card.page", "link.open"]);
  });

  it("shows a reply's command as something that cannot be run here", () => {
    const post = vi.spyOn(bridge, "post").mockImplementation(() => {});
    setLanguage("en");
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    document.body.classList.add("excerpt");
    const list = document.createElement("div");
    const run = (status: string) => commandCard({ name: "todo", data: "null", command: "ls", folder: "/work", every: 5, status } as never, "r3", 0, () => null);
    list.append(run("approve"), run("idle"));
    list.insertAdjacentHTML("beforeend", `<div class="component" id="todo"></div><div class="chat-html-render"><div class="component" id="page"></div></div>
      <div class="row user" data-id="u3"><div class="bubble user-bubble">one<br><br>two<br>three</div></div>`);
    showExcerpt(list, document.createElement("div"));
    expect(post).not.toHaveBeenCalled();
    expect(liveCardCount()).toBe(0);
    expect(list.querySelector<HTMLButtonElement>(".command-allow")!.disabled).toBe(true);
    expect(list.textContent).toContain("Not run yet");
    expect(list.querySelector("#todo")!.hasAttribute("inert")).toBe(true);
    expect(list.querySelector("#page")!.hasAttribute("inert")).toBe(false);
    expect(list.querySelector(".user-bubble > .excerpt-clamp")!.textContent).toBe("onetwothree");
    expect(list.querySelectorAll(".excerpt-clamp br")).toHaveLength(2);
    document.body.classList.remove("excerpt");
  });

  it("switches a step with a report to its replies and back, reading what the chat does not hold", async () => {
    const view = await mount();
    await view.open("T-03");
    await view.press(view.button("Show the messages")!);
    expect(view.history).toEqual([{ before: "u3", until: "r1" }]);
    const chat = await view.excerpt();
    expect(chat.state()!.messages.map(message => message.id)).toEqual(["u1", "r1", "r2"]);
    // The conclusion is only how the first reply begins: said once.
    expect(view.dialog()!.querySelector(".ticket-report-text.lead")).toBeNull();
    await view.press(view.button("Show the report")!);
    expect(view.frame()!.getAttribute("src")).toBe(page("file:///p/T-03/report.md"));
  });

  it("keeps what it can read when a reply is gone or history fails", async () => {
    const gone = await stepMessages(["r1", "x"], held, true, async () => ({ messages: older, hasMore: false, older: 0, found: true }));
    expect([gone.messages.map(message => message.id), gone.missing]).toEqual([["u1", "r1"], 1]);
    const failed = await stepMessages(["r1", "r3"], held, true, async () => { throw new Error("not connected"); });
    expect([failed.messages.map(message => message.id), failed.missing, failed.failed]).toEqual([["u3", "r3"], 1, "not connected"]);
    expect(repeatsOpening("**Direction** is off…", "Direction is off. More follows.")).toBe(true);
    expect(repeatsOpening("Worse on all five.", "| fold | score |")).toBe(false);
  });

  it("brings the step into the chat: the window closes and the chat page is asked to add the words", async () => {
    const view = await mount();
    await view.open("T-04");
    vi.useFakeTimers();
    await view.press(view.button("Bring into chat")!);
    await act(async () => { vi.runAllTimers(); });
    vi.useRealTimers();
    expect(view.dialog()).toBeNull();
    const ask = view.down.find(message => message.botling === "ticketAsk")!;
    expect(ask).toEqual({ botling: "ticketAsk", botID: bot.id, ticket: "T-02", words: "〔T-02 Method B › T-04 Confidence weights〕" });
    expect(editorMessageAllowed("down", ask)).toBe(true);
  });

  it("is as tall as the report's page says, and keeps that height while the next one loads", async () => {
    const view = await mount();
    const body = () => view.dialog()!.querySelector<HTMLElement>(".ticket-report-body")!;
    const measured = (url: string, height: number) => act(async () => {
      window.dispatchEvent(new CustomEvent(REPORT_HEIGHT, { detail: { page: page(url), height } }));
    });
    await view.open("T-03");
    expect(body().classList.contains("waiting")).toBe(true);
    await measured("file:///p/T-02/report.md", 900);
    expect(body().classList.contains("waiting")).toBe(true);
    await measured("file:///p/T-03/report.md", 210);
    expect([body().style.height, body().classList.contains("waiting")]).toEqual(["210px", false]);
    await measured("file:///p/T-02/report.md", 900);
    expect(body().style.height).toBe("210px");
    Object.defineProperty(body(), "offsetHeight", { configurable: true, value: 210 });
    await view.press(view.button("Next step")!);
    expect(body().style.height).toBe("");
    await view.press(view.button("Next step")!);
    expect([body().style.height, body().classList.contains("waiting")]).toEqual(["210px", true]);
  });

  it("takes the full height when no height comes", async () => {
    const view = await mount();
    await view.open("T-03");
    vi.useFakeTimers();
    await act(async () => { view.frame()!.dispatchEvent(new Event("load")); });
    await act(async () => { vi.runAllTimers(); });
    vi.useRealTimers();
    expect(view.dialog()!.querySelector<HTMLElement>(".ticket-report-body")!.style.height).toBe("100vh");
  });

  it("shows why a report could not be loaded", async () => {
    const view = await mount("report.md is gone");
    await view.open("T-03");
    expect(view.frame()).toBeNull();
    expect(view.dialog()!.querySelector('[role="status"]')!.textContent).toContain("report.md is gone");
  });

  it("keeps full size and reveal in Finder within reach", async () => {
    const view = await mount();
    await view.open("T-03");
    await view.press(view.button("Show in folder") ?? view.button("Show in Finder")!);
    expect(view.opened.at(-1)).toEqual({ url: "file:///p/T-03/report.md", reveal: true });
    await view.press(view.button("Open full size")!);
    expect(view.dialog()).toBeNull();
    expect(document.querySelector(".report-viewer iframe")!.getAttribute("src")).toBe(page("file:///p/T-03/report.md"));
  });
});

describe("the ticket pane", () => {
  const post = vi.fn();
  beforeEach(() => {
    localStorage.clear();
    setLanguage("zh-Hant");
    post.mockClear();
    vi.spyOn(bridge, "post").mockImplementation(post);
    setComposerHost(fake<ComposerHost>({ configureModels: vi.fn(async () => fake<ModelPreferences>({})) }));
  });
  const panel = () => {
    const box = { text: "Already typed", setText(text: string) { this.text = text; }, append(text: string) { this.text += text; }, focus() {} };
    const made = new TicketPanel(box);
    made.update({ botID: "project", ticketMode: true, tickets } as unknown as ChatState, document.createElement("div"));
    return { box, made };
  };

  it("asks for the floating report from the ticket's icon and a part's", () => {
    panel();
    document.querySelector<HTMLButtonElement>('.ticket-unit[data-ticket="T-02"] .ticket-main')!.click();
    for (const button of document.querySelectorAll<HTMLButtonElement>('[aria-label="打開報告"]')) button.click();
    // Every step has the icon: one without a report opens on its conclusion.
    expect(post.mock.calls.map(call => call[0]).filter(action => action.type === "openTicketStep")).toEqual([
      { type: "openTicketStep", ticket: "T-02", step: "T-02" },
      { type: "openTicketStep", ticket: "T-02", step: "T-03" },
      { type: "openTicketStep", ticket: "T-02", step: "T-04" },
    ]);
  });

  it("adds the brought words after what is already in the box, once, without sending", () => {
    const { box, made } = panel();
    for (let press = 0; press < 2; press++) made.ask("T-02", "〔T-02 Method B〕");
    expect(box.text).toBe("Already typed\n〔T-02 Method B〕");
  });
});

it("sends Escape on from a report's frame only", () => {
  let listener: (event: unknown, input: { type: string; key: string }) => void = () => {};
  const report = { url: "botling-card://page/x", parent: { url: "app://botling/index.html", parent: null } };
  const contents = { focusedFrame: { url: "about:srcdoc", parent: report as object | null }, executeJavaScript: vi.fn(async () => {}),
    on: (_name: string, fn: typeof listener) => { listener = fn; } };
  forwardFrameEscape(contents as unknown as Parameters<typeof forwardFrameEscape>[0]);
  listener({}, { type: "keyDown", key: "a" });
  listener({}, { type: "keyUp", key: "Escape" });
  expect(contents.executeJavaScript).not.toHaveBeenCalled();
  listener({}, { type: "keyDown", key: "Escape" });
  expect(contents.executeJavaScript).toHaveBeenCalledWith(`window.dispatchEvent(new Event("${FRAME_ESCAPE}"))`);
  contents.focusedFrame = { url: "app://botling/index.html", parent: null };
  listener({}, { type: "keyDown", key: "Escape" });
  expect(contents.executeJavaScript).toHaveBeenCalledTimes(1);
  // The chat page itself keeps its Escape; the one embedded in the window sends it on.
  contents.focusedFrame = { url: "botling-chat://chat", parent: null };
  listener({}, { type: "keyDown", key: "Escape" });
  expect(contents.executeJavaScript).toHaveBeenCalledTimes(1);
  contents.focusedFrame = { url: "botling-chat://chat", parent: { url: "app://botling/index.html", parent: null } };
  listener({}, { type: "keyDown", key: "Escape" });
  expect(contents.executeJavaScript).toHaveBeenCalledTimes(2);
});

const reportPage = "botling-card://page/x";
const frameOf = (url: string, parent: string, routingId = 1) => ({ url, parent: { url: parent }, processId: 1, routingId });

/** Main's side of the window: the frames it has, the page the floating window shows, and the debugging protocol. */
function measuring(frames: object[], { attached = false, lateBy = 0, wanted = reportPage as string | null } = {}) {
  let listener = () => {};
  const tree = { nodeId: 1, nodeName: "#document", children: [{ nodeId: 2, nodeName: "HTML", children: [
    { nodeId: 3, nodeName: "IFRAME", contentDocument: { nodeId: 4, nodeName: "#document", children: [{ nodeId: 5, nodeName: "HTML" }] } }] }] };
  const answers: Record<string, unknown> = { "Target.attachToTarget": { sessionId: "s" }, "DOM.getDocument": { root: tree },
    "DOM.getBoxModel": { model: { height: 209.4 } } };
  let held = attached, missing = lateBy;
  const sendCommand = vi.fn(async (method: string, _params?: unknown) => method !== "Target.getTargets" ? answers[method]
    : { targetInfos: missing-- > 0 ? [] : [{ targetId: "other", type: "iframe", url: "botling-card://page/y" }, { targetId: "t", type: "iframe", url: reportPage }] });
  const attach = vi.fn(() => { held = true; });
  const told: string[] = [];
  const contents = { mainFrame: { framesInSubtree: frames },
    executeJavaScript: vi.fn(async (code: string) => code.startsWith("document.") ? wanted : void told.push(code)),
    debugger: { isAttached: () => held, attach, detach: () => { held = false; }, sendCommand },
    on: (_name: string, fn: typeof listener) => { listener = fn; } };
  forwardReportHeight(contents as unknown as Parameters<typeof forwardReportHeight>[0]);
  const load = async () => { listener(); await vi.advanceTimersByTimeAsync(1000); };
  return { load, told, sendCommand, attach, held: () => held, run: contents.executeJavaScript };
}

describe("the report's height, read by main", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const report = frameOf("about:srcdoc", reportPage);

  it("reads it without running anything in the report, and tells the app page once", async () => {
    const main = measuring([report]);
    await main.load();
    await main.load();
    expect(main.sendCommand.mock.calls.find(call => call[0] === "Target.attachToTarget")![1]).toEqual({ targetId: "t", flatten: true });
    expect(main.sendCommand.mock.calls.find(call => call[0] === "DOM.getBoxModel")![1]).toEqual({ nodeId: 5 });
    expect(main.held()).toBe(false);
    expect(main.attach).toHaveBeenCalledTimes(1);
    expect(main.told).toEqual([`window.dispatchEvent(new CustomEvent("${REPORT_HEIGHT}",{detail:{"page":"${reportPage}","height":211}}))`]);
  });

  it("looks at nothing when no report's own frame is there", async () => {
    const main = measuring([frameOf("about:blank", reportPage), frameOf("about:srcdoc", "app://botling/index.html", 2)]);
    await main.load();
    expect(main.run).not.toHaveBeenCalled();
  });

  it("leaves alone a report page the floating window does not show", async () => {
    const main = measuring([report], { wanted: null });
    await main.load();
    expect(main.attach).not.toHaveBeenCalled();
  });

  it("never takes over a debugger someone else holds", async () => {
    const main = measuring([report], { attached: true });
    await main.load();
    expect(main.attach).not.toHaveBeenCalled();
    expect(main.told).toEqual([]);
  });

  it("asks again when the frame is not listed yet, and gives up after a few times", async () => {
    const late = measuring([report], { lateBy: 2 });
    await late.load();
    expect(late.told).toHaveLength(1);
    const never = measuring([report], { lateBy: 99 });
    await never.load();
    expect(never.attach).toHaveBeenCalledTimes(4);
    expect(never.told).toEqual([]);
  });
});

it("takes a ticket's id no longer than the wire allows", () => {
  const ask = (ticket: string) => editorMessageAllowed("down", { botling: "ticketAsk", botID: "project", ticket, words: "Quote" });
  expect([ask("T".repeat(16)), ask("T".repeat(17))]).toEqual([true, false]);
});

it("does not let anything but a click claim to be the user asking for a step", async () => {
  await import("../../src/renderer/chat-frame/shim");
  const post = () => webkitBridge().postMessage({ type: "openTicketStep", ticket: "T-02", step: "T-03" });
  window.addEventListener("message", post, { once: true });
  window.dispatchEvent(new MessageEvent("message"));
  window.addEventListener("click", post, { once: true });
  window.dispatchEvent(new MouseEvent("click"));
  expect(toShell.mock.calls.map(call => (call[0] as { linkSource: string }).linkSource)).toEqual(["component", "component"]);
});
