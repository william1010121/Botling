// @vitest-environment jsdom
// The watched worker's Resume icon (the chat page's `resumeWorker`): the host sends `agent.message` with the run it showed,
// only for the worker it is showing, only while that run is still the resumable one, and a double press sends once.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION, RequestEnvelope, type BotView, type ResultOf, type SubagentView } from "../../src/contract";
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
  phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["agy"], job: null, subagentRows: [] };

const worker: SubagentView = { id: "task-1", title: "Resume fixture", owner: "Project", status: "stopped", type: "agy-worker", model: null, engine: "agy",
  execution: { run: 1, ownerSessionId: "owner", threadId: "session-1", turnId: null }, resumeRun: 1, prompt: "Original task", steps: [], result: null,
  startedAt: new Date(0).toISOString(), endedAt: new Date(1).toISOString() };

afterEach(() => {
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
  const sent: unknown[] = [];
  let answer: (() => void) | null = null;
  const client = new Client({ protocol: PROTOCOL_VERSION, subscribe(fn) { respond = fn; return () => {}; },
    post(envelope) {
      const { id, cmd } = RequestEnvelope.parse(envelope);
      if (cmd.type === "agent.message") {
        sent.push(cmd);
        // Answered only when the test says so: a second press meanwhile is the double press.
        answer = () => respond({ v: PROTOCOL_VERSION, id, ok: true, result: { agentId: "a1", how: "newRun", run: 2 } });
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
  vi.spyOn(frame, "postMessage").mockImplementation(() => {});
  const press = (action: { id: string; run: number }) => act(async () => {
    window.dispatchEvent(new MessageEvent("message", { source: frame, origin: CHAT_ORIGIN, data: { botling: "action", action: { type: "resumeWorker", ...action } } as FrameMessage }));
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  const settle = () => act(async () => { answer?.(); for (let i = 0; i < 5; i += 1) await Promise.resolve(); });
  return { store, sent, press, settle, onError, unmount: () => act(async () => root.unmount()) };
}

it("sends the shown run's Resume once, and nothing for another worker, another run or a run at work", async () => {
  const view = await mount();
  try {
    await act(async () => view.store.watch(worker));
    await view.press({ id: "task-2", run: 1 });
    await view.press({ id: "task-1", run: 2 });
    expect(view.sent).toEqual([]);
    await view.press({ id: "task-1", run: 1 });
    await view.press({ id: "task-1", run: 1 });
    expect(view.sent).toEqual([{ type: "agent.message", botId: bot.id, subagentId: "task-1", resumeRun: 1, text: expect.stringContaining("saved conversation") }]);
    await view.settle();
    // A stale view that still names the run while it is at work again sends nothing.
    await act(async () => view.store.watch({ ...worker, status: "running" }));
    await view.press({ id: "task-1", run: 1 });
    await act(async () => view.store.watch({ ...worker, status: "running", resumeRun: null }));
    await view.press({ id: "task-1", run: 1 });
    await act(async () => view.store.watch({ ...worker, resumeRun: null }));
    await view.press({ id: "task-1", run: 1 });
    expect(view.sent).toHaveLength(1);
    expect(view.onError).not.toHaveBeenCalled();
  } finally { await view.unmount(); }
});
