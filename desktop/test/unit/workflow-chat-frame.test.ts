// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION, RequestEnvelope, type BotView, type ResultOf } from "../../src/contract";
import { ChatFrame } from "../../src/renderer/chat-frame/ChatFrame";
import { CHAT_ORIGIN, type FrameMessage, type ShellMessage } from "../../src/renderer/chat-frame/protocol";
import { Client } from "../../src/renderer/client";
import { WorkspaceStore } from "../../src/renderer/store";
import { composerBarMessage } from "../../src/renderer/ComposerBar";
import { floatChatMessage, resendFloatChrome } from "../../src/renderer/FloatingChat";
import { setReportOpener } from "../../src/renderer/report-opener";
import "../../src/renderer/chat-frame/composer-transport";

vi.mock("../../src/renderer/ComposerBar", async (original) => ({
  ...await original<typeof import("../../src/renderer/ComposerBar")>(), composerBarMessage: vi.fn(),
}));
vi.mock("../../src/renderer/FloatingChat", async (original) => ({
  ...await original<typeof import("../../src/renderer/FloatingChat")>(), floatChatMessage: vi.fn(), resendFloatChrome: vi.fn(),
}));
vi.mock("../../src/renderer/report-opener", async (original) => ({
  ...await original<typeof import("../../src/renderer/report-opener")>(), setReportOpener: vi.fn(() => () => {}),
}));

const parent: BotView = { id: "project", name: "Project", role: "manager", avatar: "square", folder: "/work",
  phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
  document.body.replaceChildren();
});

async function mount(passive: boolean, bot?: BotView) {
  const store = new WorkspaceStore(async (): Promise<ResultOf<"chat.snapshot">> => ({
    epoch: "test", seq: 0, bots: bot ? [bot] : [], imported: null, components: {},
    plugins: { plugins: [], broken: [], host: { running: false, problem: null }, secretsProblem: null },
    chat: bot ? { botId: bot.id, messages: [], running: null, live: [], runs: [], heads: null } : null,
  }));
  if (bot) await store.select(bot.id);
  let respond: (message: unknown) => void = () => {};
  const client = new Client({ protocol: PROTOCOL_VERSION, subscribe(fn) { respond = fn; return () => {}; },
    post(envelope) {
      const { id } = RequestEnvelope.parse(envelope);
      queueMicrotask(() => respond({ v: PROTOCOL_VERSION, id, ok: true, result: { specs: [] } }));
    },
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(ChatFrame, { client, store, onError() {}, onSent() {}, onAsk() {}, passive })));
  const iframe = host.querySelector("iframe")!;
  const frame = iframe.contentWindow!;
  const posted: ShellMessage[] = [];
  vi.spyOn(frame, "postMessage").mockImplementation((message: ShellMessage) => { posted.push(message); });
  const focus = vi.spyOn(frame, "focus").mockImplementation(() => {});
  const deliver = (data: FrameMessage) => window.dispatchEvent(new MessageEvent("message", { source: frame, origin: CHAT_ORIGIN, data }));
  return { iframe, posted, focus, deliver, unmount: () => act(async () => root.unmount()) };
}

it.each([false, true])("only the normal iframe recovers focus in the shell (passive=%s)", async passive => {
  vi.useFakeTimers();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const view = await mount(passive);
  try {
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(view.focus).toHaveBeenCalledTimes(passive ? 0 : 1);
    expect(view.posted.some(message => message.botling === "recoverFocus")).toBe(!passive);
    expect(view.iframe.getAttribute("src")?.includes("?passiveChat=1")).toBe(passive);
  } finally { await view.unmount(); }
});

it.each([false, true])("only the primary frame drives shared chrome and report state (passive=%s)", async passive => {
  const view = await mount(passive);
  try {
    const floatAct = { botling: "floatAct", act: "collapse" } as const;
    await act(async () => {
      view.deliver(floatAct);
      view.deliver({ botling: "action", action: { type: "ready" } });
    });
    if (!passive) {
      expect(composerBarMessage).toHaveBeenCalledWith(floatAct);
      expect(floatChatMessage).toHaveBeenCalledWith(floatAct);
      expect(resendFloatChrome).toHaveBeenCalledOnce();
      expect(setReportOpener).toHaveBeenCalledOnce();
    } else {
      for (const effect of [composerBarMessage, floatChatMessage, resendFloatChrome, setReportOpener]) {
        expect(effect).not.toHaveBeenCalled();
      }
    }
  } finally { await view.unmount(); }
});

it.each([false, true])("passes the bot's graphic mode and still offers /workflow (%s)", async graphicMode => {
  const view = await mount(false, { ...parent, graphicMode });
  try {
    await act(async () => { view.deliver({ botling: "action", action: { type: "ready" } }); });
    const packet = view.posted.find(message => message.botling === "state");
    expect(packet?.state.graphicMode).toBe(graphicMode);
    expect(packet?.state.workflowEnabled).toBe(true);
  } finally { await view.unmount(); }
});
