// @vitest-environment jsdom
// What the chat page says is untrusted: an excerpt's host is told of a jump only with a text id, and of a height only
// with a number.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION, RequestEnvelope, type BotView, type ResultOf } from "../../src/contract";
import { ChatFrame } from "../../src/renderer/chat-frame/ChatFrame";
import { CHAT_ORIGIN, type FrameMessage } from "../../src/renderer/chat-frame/protocol";
import { Client } from "../../src/renderer/client";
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

it("tells an excerpt's host only of a text id and of a number for a height", async () => {
  const store = new WorkspaceStore(async (): Promise<ResultOf<"chat.snapshot">> => ({
    epoch: "test", seq: 0, bots: [bot], imported: null, components: {},
    plugins: { plugins: [], broken: [], host: { running: false, problem: null }, secretsProblem: null },
    chat: { botId: bot.id, messages: [], running: null, live: [], runs: [], heads: null },
  }));
  await store.select(bot.id);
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
  const excerpt = { ticket: "T-1", messages: [], onStep: vi.fn(), onJump: vi.fn(), onHeight: vi.fn(), onReport: vi.fn() };
  await act(async () => root.render(createElement(ChatFrame, { client, store, onError() {}, onSent() {}, onAsk() {}, excerpt })));
  const frame = host.querySelector("iframe")!.contentWindow!;
  const say = (action: Record<string, unknown>) => act(async () => {
    const data = { botling: "action", action } as FrameMessage;
    window.dispatchEvent(new MessageEvent("message", { source: frame, origin: CHAT_ORIGIN, data }));
  });
  try {
    for (const messageID of [5, ["m"], null]) await say({ type: "excerptJump", messageID });
    for (const height of ["40", ["40"], true]) await say({ type: "excerptHeight", height });
    expect(excerpt.onJump).not.toHaveBeenCalled();
    expect(excerpt.onHeight).not.toHaveBeenCalled();
    await say({ type: "excerptJump", messageID: "m" });
    await say({ type: "excerptHeight", height: 40.2 });
    expect(excerpt.onJump.mock.calls).toEqual([["m"]]);
    expect(excerpt.onHeight.mock.calls).toEqual([[41]]);
  } finally { await act(async () => root.unmount()); }
});
