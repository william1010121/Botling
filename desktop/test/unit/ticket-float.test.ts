// @vitest-environment jsdom
// A ticket step's small report floating over the window: the pane's report icon opens it, Escape or a press outside closes
// it, it walks the ticket's parts in order, and "bring into chat" adds to the input box without sending.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as bridge from "../../../Web/src/bridge";
import { setComposerHost } from "../../../Web/src/composer-host";
import { setLanguage } from "../../../Web/src/i18n";
import { TicketPanel } from "../../../Web/src/tickets";
import type { ChatState } from "../../../Web/src/types";
import { PROTOCOL_VERSION, RequestEnvelope, type BotView, type ResultOf } from "../../src/contract";
import { EDITOR_CHANNEL, editorMessageAllowed } from "../../src/editor-host-wire";
import { forwardFrameEscape } from "../../src/main/frame-escape";
import { editorBridge } from "../../src/preload/editor-bridge";
import { ChatFrame } from "../../src/renderer/chat-frame/ChatFrame";
import type { FrameMessage, ShellMessage } from "../../src/renderer/chat-frame/protocol";
import { Client } from "../../src/renderer/client";
import { WorkspaceStore } from "../../src/renderer/store";
import { FRAME_ESCAPE } from "../../src/renderer/TicketReport";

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
  }],
};
const bot = { id: "project", name: "Project", role: "manager", avatar: "square", folder: "/work", phase: "awake", working: false,
  approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [], tickets } as unknown as BotView;
const page = (url: string) => `botling-card://page/${url.split("/").at(-2)}`;

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
  delete (window as unknown as { botling?: unknown }).botling;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

/** The chat host over the native surface, as the app window runs it. */
async function mount() {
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
    chat: { botId: bot.id, messages: [], running: null, live: [], runs: [], heads: null },
  }));
  await store.select(bot.id);
  let respond: (message: unknown) => void = () => {};
  const opened: { url: string; reveal?: boolean }[] = [];
  const client = new Client({ protocol: PROTOCOL_VERSION, subscribe(fn) { respond = fn; return () => {}; },
    post(envelope) {
      const { id, cmd } = RequestEnvelope.parse(envelope);
      let result: unknown = { specs: [] };
      if (cmd.type === "link.open") {
        expect(cmd).toMatchObject({ report: true, source: "user", botId: bot.id });
        opened.push({ url: cmd.url, ...(cmd.reveal ? { reveal: true } : {}) });
        result = cmd.reveal ? { opened: true } : { opened: true, previewURL: page(cmd.url) };
      }
      queueMicrotask(() => respond({ v: PROTOCOL_VERSION, id, ok: true, result }));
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
    down, opened, dialog,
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

  it("shows a step without a report as its conclusion and goes to its messages", async () => {
    const view = await mount();
    await view.open("T-04");
    expect(view.frame()).toBeNull();
    expect(view.button("Open full size")).toBeNull();
    expect(view.dialog()!.textContent).toContain("Worse on all five.");
    expect(view.opened).toEqual([]);
    vi.useFakeTimers();
    await view.press([...view.dialog()!.querySelectorAll("button")].find(button => button.textContent?.includes("Go to the reply"))!);
    await act(async () => { vi.runAllTimers(); });
    vi.useRealTimers();
    expect(view.dialog()).toBeNull();
    expect(view.down.at(-1)).toEqual({ botling: "jumpTo", botID: bot.id, messageID: "r3" });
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
    setComposerHost({ configureModels: vi.fn(async () => {}) } as unknown as Parameters<typeof setComposerHost>[0]);
  });
  const panel = () => {
    const box = { text: "Already typed", setText(text: string) { this.text = text; }, append(text: string) { this.text += text; }, focus() {} };
    const made = new TicketPanel(box);
    made.update({ botID: "project", ticketMode: true, tickets } as unknown as ChatState, document.createElement("div"));
    return { box, made };
  };

  it("asks for the floating report from the ticket's icon and a part's", () => {
    panel();
    document.querySelector<HTMLButtonElement>(".ticket-main")!.click();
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
});
