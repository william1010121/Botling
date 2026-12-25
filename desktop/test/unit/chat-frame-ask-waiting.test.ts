// @vitest-environment jsdom
// The pane's ask button in the host (ChatFrame.tsx `askWaiting`): one ordinary message, not sent twice while on its way.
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
  phase: "awake", working: true, approvals: 0, unread: 0, subagents: 1, problem: null, heads: ["claude"], job: null, subagentRows: [] };

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); document.body.replaceChildren(); });

async function frameOf(passive: boolean) {
  const store = new WorkspaceStore(async (): Promise<ResultOf<"chat.snapshot">> => ({
    epoch: "test", seq: 0, bots: [bot], imported: null, components: {},
    plugins: { plugins: [], broken: [], host: { running: false, problem: null }, secretsProblem: null },
    chat: { botId: bot.id, messages: [], running: null, live: [], runs: [], heads: null, pendingFiles: [{ id: "f", name: "a.png", kind: "image" }] },
  }));
  await store.select(bot.id);
  let respond: (message: unknown) => void = () => {};
  const sent: unknown[] = [], reads: unknown[] = [], answers: (() => void)[] = [];
  const client = new Client({ protocol: PROTOCOL_VERSION, subscribe(fn) { respond = fn; return () => {}; },
    post(envelope) {
      const { id, cmd } = RequestEnvelope.parse(envelope);
      if (cmd.type === "chat.send") {
        sent.push(cmd);
        answers.push(() => respond({ v: PROTOCOL_VERSION, id, ok: true, result: { messageId: "m", turnId: "t" } }));
        return;
      }
      if (cmd.type === "waits.view") reads.push(cmd);
      queueMicrotask(() => respond({ v: PROTOCOL_VERSION, id, ok: true, result: { specs: [] } }));
    },
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(ChatFrame, { client, store, passive, onError: vi.fn(), onSent() {}, onAsk() {} })));
  const frame = host.querySelector("iframe")!.contentWindow!;
  vi.spyOn(frame, "postMessage").mockImplementation(() => {});
  const say = (action: object) => act(async () => {
    window.dispatchEvent(new MessageEvent("message", { source: frame, origin: CHAT_ORIGIN, data: { botling: "action", action } as unknown as FrameMessage }));
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  const done = () => act(async () => root.unmount());
  return { say, sent, reads, answers, done };
}

it("sends the question as an ordinary message, once while it is on its way, calling no one in and leaving the input box's files", async () => {
  const { say, sent, answers, done } = await frameOf(false);
  const ask = () => say({ type: "askWaiting", id: "w1", text: "What is it doing?" });
  await ask(); await ask();
  expect(sent).toEqual([{ type: "chat.send", botId: bot.id, text: "What is it doing?", noCallIns: true, keepFiles: true }]);
  await act(async () => { answers[0]!(); for (let i = 0; i < 5; i += 1) await Promise.resolve(); });
  await ask();
  expect(sent).toHaveLength(2);
  await done();
});

it("takes neither a read nor a question from the read-only excerpt", async () => {
  const { say, sent, reads, done } = await frameOf(true);
  await say({ type: "waitRows" });
  await say({ type: "askWaiting", id: "w1", text: "What is it doing?" });
  expect([sent, reads]).toEqual([[], []]);
  await done();
});
