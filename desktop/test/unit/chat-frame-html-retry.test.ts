// @vitest-environment jsdom
// The app's answer to the chat page when it cannot read a chart: `retry: true` only for a failure that may pass, so the
// card asks again; a definite refusal goes without it and shows at once.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION, RequestEnvelope, type BotView, type ErrorCode, type ResultOf } from "../../src/contract";
import { ChatFrame } from "../../src/renderer/chat-frame/ChatFrame";
import { CHAT_ORIGIN, type FrameMessage } from "../../src/renderer/chat-frame/protocol";
import { Client } from "../../src/renderer/client";
import { postToChat } from "../../src/renderer/editor-surface";
import { WorkspaceStore } from "../../src/renderer/store";

vi.mock("../../src/renderer/editor-surface", async (original) => ({
  ...await original<typeof import("../../src/renderer/editor-surface")>(), postToChat: vi.fn(),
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

const bot: BotView = { id: "project", name: "Project", role: "manager", avatar: "square", folder: "/work",
  phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

it.each([["core_unavailable", true], ["not_found", false]] as const)("answers a chart read that failed with %s (retry: %s)", async (code: ErrorCode, retry: boolean) => {
  const store = new WorkspaceStore(async (): Promise<ResultOf<"chat.snapshot">> => ({
    epoch: "test", seq: 0, bots: [bot], imported: null, components: {},
    plugins: { plugins: [], broken: [], host: { running: false, problem: null }, secretsProblem: null },
    chat: { botId: bot.id, messages: [], running: null, live: [], runs: [], heads: null },
  }));
  await store.select(bot.id);
  let respond: (message: unknown) => void = () => {};
  const client = new Client({ protocol: PROTOCOL_VERSION, subscribe(fn) { respond = fn; return () => {}; },
    post(envelope) {
      const { id, cmd } = RequestEnvelope.parse(envelope);
      queueMicrotask(() => respond(cmd.type === "chat.htmlRender"
        ? { v: PROTOCOL_VERSION, id, ok: false, error: { code, message: "No." } }
        : { v: PROTOCOL_VERSION, id, ok: true, result: { specs: [] } }));
    },
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(ChatFrame, { client, store, onError() {}, onSent() {}, onAsk() {} })));
  const frame = host.querySelector("iframe")!.contentWindow!;
  const id = "12345678-1234-1234-1234-123456789012";
  try {
    await act(async () => {
      const data: FrameMessage = { botling: "action", action: { type: "readHtmlRender", id, botID: bot.id, messageID: "m", renderID: "a".repeat(64) } };
      window.dispatchEvent(new MessageEvent("message", { source: frame, origin: CHAT_ORIGIN, data }));
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
    });
    const answers = vi.mocked(postToChat).mock.calls.map(([message]) => message).filter(message => message.botling === "htmlRender");
    expect(answers).toEqual([{ botling: "htmlRender", id, html: null, ...(retry ? { retry: true } : {}) }]);
  } finally { await act(async () => root.unmount()); vi.mocked(postToChat).mockClear(); }
});
