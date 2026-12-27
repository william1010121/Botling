// @vitest-environment jsdom
// A worker's row in the right pane opens the worker in a floating window over the chat: the chat and what it shows stay,
// the window follows the worker, only its "full view" button goes to it, and nothing in it acts.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION, RequestEnvelope, type BotView, type ResultOf, type SubagentView } from "../../src/contract";
import type { WaitRow } from "../../src/contract/waits";
import { editorMessageAllowed } from "../../src/editor-host-wire";
import { ChatFrame } from "../../src/renderer/chat-frame/ChatFrame";
import { pressRow } from "../../src/renderer/chat-frame/press-row";
import { CHAT_ORIGIN, type ShellMessage } from "../../src/renderer/chat-frame/protocol";
import { Client } from "../../src/renderer/client";
import { FRAME_ESCAPE } from "../../src/renderer/TicketReport";
import { WorkspaceStore } from "../../src/renderer/store";

vi.mock("../../src/renderer/ComposerBar", async (original) => ({
  ...await original<typeof import("../../src/renderer/ComposerBar")>(), composerBarMessage: vi.fn(),
}));
vi.mock("../../src/renderer/FloatingChat", async (original) => ({
  ...await original<typeof import("../../src/renderer/FloatingChat")>(), floatChatMessage: vi.fn(), resendFloatChrome: vi.fn(),
}));
vi.mock("../../src/renderer/report-opener", async (original) => ({
  ...await original<typeof import("../../src/renderer/report-opener")>(), setReportOpener: vi.fn(() => () => {}),
}));

const bot: BotView = { id: "project", name: "Project", role: "manager", avatar: "square", folder: "/work",
  phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };
const worker = (id: string, more: Partial<SubagentView> = {}): SubagentView => ({ id, title: `Title ${id}`, owner: "Project", status: "running",
  type: "claude-worker", model: null, engine: "claude", resumeRun: null, execution: null, prompt: `Task of ${id}`, steps: [], result: null,
  startedAt: new Date(0).toISOString(), endedAt: null, ...more });
const row: WaitRow = { id: "w1", kind: "worker", name: "Trainer", real: true, on: { type: "working", text: "" }, startedAt: 0,
  progress: { current: 3, total: 10, percent: 30 }, label: "runs done" };

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

async function mount() {
  const store = new WorkspaceStore(async (): Promise<ResultOf<"chat.snapshot">> => ({
    epoch: "test", seq: 0, bots: [bot], imported: null, components: {},
    plugins: { plugins: [], broken: [], host: { running: false, problem: null }, secretsProblem: null },
    chat: { botId: bot.id, messages: [], running: null, live: [], runs: [], heads: null },
  }));
  await store.select(bot.id);
  let respond: (message: unknown) => void = () => {};
  const commands: string[] = [];
  const client = new Client({ protocol: PROTOCOL_VERSION, subscribe(fn) { respond = fn; return () => {}; },
    post(envelope) {
      const { id, cmd } = RequestEnvelope.parse(envelope);
      commands.push(cmd.type);
      const ok = (result: unknown) => queueMicrotask(() => respond({ v: PROTOCOL_VERSION, id, ok: true, result }));
      if (cmd.type === "subagent.view") {
        if (cmd.subagentId === "gone") queueMicrotask(() => respond({ v: PROTOCOL_VERSION, id, ok: false, error: { code: "internal", message: "no such worker" } }));
        else ok({ subagent: worker(cmd.subagentId) });
      } else ok(cmd.type === "waits.view" ? { waits: [row] } : { specs: [] });
    } });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const flush = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };
  await act(async () => root.render(createElement(ChatFrame, { client, store, onError: (error: unknown) => { throw error; }, onSent() {}, onAsk() {} })));
  cleanup = () => act(async () => root.unmount());
  const chat = host.querySelector<HTMLIFrameElement>("iframe#chat-frame")!;
  const down: ShellMessage[] = [];
  vi.spyOn(chat.contentWindow!, "postMessage").mockImplementation(((message: ShellMessage) => { down.push(message); }) as Window["postMessage"]);
  const from = (frame: HTMLIFrameElement, action: Record<string, unknown>) => act(async () => {
    window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, origin: CHAT_ORIGIN, data: { botling: "action", linkSource: "user", action } }));
    await flush();
  });
  const dialog = () => document.querySelector<HTMLDialogElement>("dialog.worker-window");
  await from(chat, { type: "ready" });
  return {
    store, commands, down, dialog,
    page: (action: Record<string, unknown>) => from(chat, action),
    peek: (id: string) => from(chat, { type: "peekWorker", id, name: `Row ${id}` }),
    button: (label: string) => dialog()!.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!,
    press: (element: Element, at: { clientX?: number; clientY?: number } = {}) => act(async () => { element.dispatchEvent(new MouseEvent("click", { bubbles: true, ...at })); await flush(); }),
    update: (subagent: SubagentView) => act(async () => { respond({ v: PROTOCOL_VERSION, epoch: "test", seq: 1, event: { type: "subagent.updated", botId: bot.id, subagent } }); await flush(); }),
    /** The chat page inside the window: what it was sent once it said it was up, and a way to speak as it. */
    async inner() {
      const frame = dialog()!.querySelector<HTMLIFrameElement>("iframe.passive-parent-chat")!;
      const sent: ShellMessage[] = [];
      vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(((message: ShellMessage) => { sent.push(message); }) as Window["postMessage"]);
      await from(frame, { type: "ready" });
      return { say: (action: Record<string, unknown>) => from(frame, action), state: () => sent.findLast(message => message.botling === "state")?.state };
    },
  };
}

it("shows the worker over the chat, which stays selected and is sent nothing", async () => {
  const view = await mount();
  const before = { chat: view.store.getChatView(), sent: view.down.length };
  await view.peek("w1");
  expect(view.dialog()!.open).toBe(true);
  expect(view.dialog()!.querySelector("header")!.textContent).toBe("Title w1");
  const status = view.dialog()!.querySelector(".worker-window-status")!;
  expect(status.textContent).toContain("runs done");
  expect(status.textContent).toContain("3 / 10");
  expect(status.querySelector("[role=progressbar]")!.getAttribute("aria-valuenow")).toBe("30");
  const inner = await view.inner();
  expect(inner.state()).toMatchObject({ botID: "project/w1", peek: true, subagent: { id: "w1", status: "running" } });
  expect(inner.state()!.messages[0]!.text).toBe("Task of w1");
  expect(view.store.getChatView()).toBe(before.chat);
  expect(view.store.getView().subagent).toBeNull();
  expect(view.down.slice(before.sent)).toEqual([]);
});

it("follows the worker to its end and keeps showing it", async () => {
  const view = await mount();
  await view.peek("w1");
  await view.update(worker("other", { status: "failed" }));
  await view.update(worker("w1", { status: "completed", result: "Done it.", endedAt: new Date(1000).toISOString() }));
  expect(view.dialog()!.querySelector(".worker-window-state")!.textContent).toBe("Done");
  expect(view.dialog()!.querySelector("[role=progressbar]")).toBeNull();
  expect((await view.inner()).state()!.messages.at(-1)!.text).toBe("Done it.");
});

it("says a worker it cannot read cannot be read", async () => {
  const view = await mount();
  await view.peek("gone");
  expect(view.dialog()!.querySelector("[role=status]")!.textContent).toBe("This worker can't be read.");
  expect(view.dialog()!.querySelector("header")!.textContent).toBe("Row gone");
});

it("goes to the worker's full view only by its button", async () => {
  const view = await mount();
  await view.peek("w1");
  await view.press(view.button("Open the full view"));
  expect(view.dialog()).toBeNull();
  expect(view.store.getView().subagent).toMatchObject({ id: "w1" });
});

it("lets the worker shown to read act on nothing", async () => {
  const view = await mount();
  await view.peek("w1");
  const inner = await view.inner();
  const before = view.commands.length;
  for (const action of [{ type: "openSubagent", id: "w2" }, { type: "peekWorker", id: "w2", name: "x" }, { type: "closeSubagent" },
    { type: "resumeWorker", id: "w1", run: 1 }, { type: "stopWorkerWait", id: "w1" }, { type: "send", text: "hello" }]) await inner.say(action);
  expect(view.commands.slice(before)).toEqual([]);
  expect(view.store.getView().subagent).toBeNull();
  expect(view.dialog()!.querySelector("header")!.textContent).toBe("Title w1");
});

it("shows another row's worker in the same window, and closes on its button, Escape or a press beside it", async () => {
  const view = await mount();
  await view.peek("w1");
  await view.peek("w2");
  expect(document.querySelectorAll("dialog.worker-window")).toHaveLength(1);
  expect(view.dialog()!.querySelector("header")!.textContent).toBe("Title w2");
  await view.press(view.button("Close"));
  expect(view.dialog()).toBeNull();
  await view.peek("w1");
  await act(async () => { window.dispatchEvent(new Event(FRAME_ESCAPE)); });
  expect(view.dialog()).toBeNull();
  // Beside the window over the chat page: the page is asked what is there, and closes it when no row is.
  vi.spyOn(document.querySelector("iframe#chat-frame")!, "getBoundingClientRect").mockReturnValue({ left: 100, top: 50, right: 900, bottom: 650, width: 800, height: 600 } as DOMRect);
  await view.peek("w1");
  await view.press(view.dialog()!.querySelector(".ticket-report-panel header")!);
  expect(view.dialog()).not.toBeNull();
  const backdrop = view.dialog()!.querySelector(".worker-window-backdrop")!;
  await view.press(backdrop, { clientX: 850, clientY: 90 });
  const asked = view.down.filter(message => message.botling === "pressRow").at(-1)!;
  expect(asked).toEqual({ botling: "pressRow", x: 750 / 800, y: 40 / 600 });
  expect(editorMessageAllowed("down", asked)).toBe(true);
  expect(view.dialog()).not.toBeNull();
  await view.page({ type: "peekMissed" });
  expect(view.dialog()).toBeNull();
  // Outside the chat page altogether: closed at once.
  await view.peek("w1");
  await view.press(view.dialog()!.querySelector(".worker-window-backdrop")!, { clientX: 20, clientY: 20 });
  expect(view.dialog()).toBeNull();
});

it("presses the worker row at that fraction of the page, in either pane, and nothing on a row's own button", () => {
  vi.stubGlobal("innerWidth", 400);
  vi.stubGlobal("innerHeight", 200);
  for (const [row, button] of [["wait-row", "wait-ask"], ["run-row", "ticket-icon"]] as const) {
    document.body.innerHTML = `<div class="${row} opens"><span></span><button class="${button}"></button></div>`;
    const pressed = vi.fn();
    document.querySelector(`.${row}`)!.addEventListener("click", pressed);
    const at = vi.fn(() => document.querySelector("span"));
    document.elementFromPoint = at;
    expect(pressRow(0.75, 0.5)).toBe(true);
    expect(at).toHaveBeenCalledWith(300, 100);
    expect(pressed).toHaveBeenCalledOnce();
    document.elementFromPoint = () => document.querySelector("button");
    expect(pressRow(0.75, 0.5)).toBe(false);
    expect(pressed).toHaveBeenCalledOnce();
  }
  delete (document as { elementFromPoint?: unknown }).elementFromPoint;
});
