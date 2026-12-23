// @vitest-environment jsdom
// A pick on a card that is gone by the time it arrives (the restart-hold card closed when its wait ended, or it was answered in
// another window) was already answered: the chat page's host shows no error for it. Any other failure of a pick still shows.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION, RequestEnvelope, type BotView, type ResultOf } from "../../src/contract";
import { ChatFrame } from "../../src/renderer/chat-frame/ChatFrame";
import { CHAT_ORIGIN, type FrameMessage } from "../../src/renderer/chat-frame/protocol";
import { Client, RequestFailed } from "../../src/renderer/client";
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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

/** The chat frame with a core that answers every `chat.choose` with `code`. */
async function mount(code: "not_found" | "internal") {
  const store = new WorkspaceStore(async (): Promise<ResultOf<"chat.snapshot">> => ({
    epoch: "test", seq: 0, bots: [bot], imported: null, components: {},
    plugins: { plugins: [], broken: [], host: { running: false, problem: null }, secretsProblem: null },
    chat: { botId: bot.id, messages: [], running: null, live: [], runs: [], heads: null },
  }));
  await store.select(bot.id);
  let respond: (message: unknown) => void = () => {};
  const chosen: unknown[] = [];
  const client = new Client({ protocol: PROTOCOL_VERSION, subscribe(fn) { respond = fn; return () => {}; },
    post(envelope) {
      const { id, cmd } = RequestEnvelope.parse(envelope);
      if (cmd.type === "chat.choose") {
        chosen.push(cmd);
        queueMicrotask(() => respond({ v: PROTOCOL_VERSION, id, ok: false, error: { code, message: code === "not_found" ? "No such question." : "It broke." } }));
        return;
      }
      queueMicrotask(() => respond({ v: PROTOCOL_VERSION, id, ok: true, result: { specs: [] } }));
    },
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onError = vi.fn();
  await act(async () => root.render(createElement(ChatFrame, { client, store, onError, onSent() {}, onAsk() {} })));
  const frame = host.querySelector("iframe")!.contentWindow!;
  const posted = vi.spyOn(frame, "postMessage").mockImplementation(() => {});
  const deliver = (data: FrameMessage) => window.dispatchEvent(new MessageEvent("message", { source: frame, origin: CHAT_ORIGIN, data }));
  const pick = () => act(async () => {
    deliver({ botling: "action", action: { type: "choose", messageID: "hold-card", index: 1 } });
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  const lost = () => posted.mock.calls.map(([message]) => message as { botling?: string }).filter((message) => message.botling === "answerFailed");
  return { onError, chosen, pick, lost, unmount: () => act(async () => root.unmount()) };
}

it("a pick on a card that is already gone shows no error", async () => {
  const view = await mount("not_found");
  try {
    await view.pick();
    expect(view.chosen).toEqual([{ type: "chat.choose", botId: bot.id, messageId: "hold-card", index: 1 }]);
    expect(view.onError).not.toHaveBeenCalled();
  } finally { await view.unmount(); }
});

it("any other failure of a pick is still shown", async () => {
  const view = await mount("internal");
  try {
    await view.pick();
    expect(view.chosen).toHaveLength(1);
    expect(view.onError).toHaveBeenCalledOnce();
    expect(view.onError.mock.calls[0]![0]).toBeInstanceOf(RequestFailed);
    expect(view.lost()).toEqual([{ botling: "answerFailed", botID: bot.id, messageID: "hold-card", words: [] }]);
  } finally { await view.unmount(); }
});
