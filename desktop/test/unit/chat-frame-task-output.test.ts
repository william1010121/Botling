// @vitest-environment jsdom
// A background-work line pressed in the chat: the chat page asks `taskOutput`, the host reads `task.output` and hands the
// answer back to the surface that asked. The app window draws the chat on the native surface (no iframe in the shell).
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { resetTaskChips, taskChips, taskOutput } from "../../../Web/src/tasks";
import type { TaskChipView } from "../../../Web/src/types";
import { PROTOCOL_VERSION, RequestEnvelope, type BotView, type ResultOf } from "../../src/contract";
import { EDITOR_CHANNEL, editorMessageAllowed } from "../../src/editor-host-wire";
import { editorBridge } from "../../src/preload/editor-bridge";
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
  phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude", "codex"], job: null, subagentRows: [] };

const line = (id: string, kind: TaskChipView["kind"]): TaskChipView => ({ id, kind, title: id, status: "running", started: 0, ended: null, detail: null });
const kinds = [line("routine:watch-1", "cron"), line("toolu_command", "command"), line("toolu_agent", "agent"), line("toolu_monitor", "monitor")];

afterEach(() => {
  delete (window as unknown as { botling?: unknown }).botling;
  resetTaskChips();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

/** The host mounted over the native surface (as the app window runs it) or over its iframe (the browser build). */
async function mount(native: boolean) {
  const down: { botling: string }[] = [];
  const listeners = new Map<string, (event: unknown, value: unknown) => void>();
  const stamp = { surfaceId: "surface", documentGeneration: "document" };
  if (native) {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const editorHost = editorBridge({
      on: (channel: string, listener: (event: unknown, value: unknown) => void) => listeners.set(channel, listener),
      send: (channel: string, packet: { message: { botling: string } }) => { if (channel === EDITOR_CHANNEL.down) down.push(packet.message); },
    } as unknown as Parameters<typeof editorBridge>[0], "shell");
    Object.defineProperty(window, "botling", { value: { editorHost }, configurable: true });
  }
  const store = new WorkspaceStore(async (): Promise<ResultOf<"chat.snapshot">> => ({
    epoch: "test", seq: 0, bots: [bot], imported: null, components: {},
    plugins: { plugins: [], broken: [], host: { running: false, problem: null }, secretsProblem: null },
    chat: { botId: bot.id, messages: [], running: null, live: [], runs: [], heads: null },
  }));
  await store.select(bot.id);
  let respond: (message: unknown) => void = () => {};
  const asked: unknown[] = [];
  const host_ = { fails: false };
  const client = new Client({ protocol: PROTOCOL_VERSION, subscribe(fn) { respond = fn; return () => {}; },
    post(envelope) {
      const { id, cmd } = RequestEnvelope.parse(envelope);
      if (cmd.type === "task.output") {
        asked.push(cmd);
        queueMicrotask(() => respond(host_.fails
          ? { v: PROTOCOL_VERSION, id, ok: false, error: { code: "internal", message: "boom" } }
          : { v: PROTOCOL_VERSION, id, ok: true, result: { text: `output of ${cmd.taskId}` } }));
        return;
      }
      queueMicrotask(() => respond({ v: PROTOCOL_VERSION, id, ok: true, result: { specs: [] } }));
    },
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root_ = document.createElement("div");
  document.body.append(root_);
  const root = createRoot(root_);
  const onError = vi.fn();
  await act(async () => root.render(createElement(ChatFrame, { client, store, onError, onSent() {}, onAsk() {} })));
  const flush = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };
  const frame = root_.querySelector("iframe")?.contentWindow;
  if (native) {
    expect(frame).toBeUndefined();
    await act(async () => { listeners.get(EDITOR_CHANNEL.bound)!({}, stamp); await flush(); });
  } else {
    vi.spyOn(frame!, "postMessage").mockImplementation(((message: { botling: string }) => { down.push(message); }) as Window["postMessage"]);
  }
  const ask = (messageID: string, taskID: string) => act(async () => {
    const data = { botling: "action", action: { type: "taskOutput", messageID, taskID } } as FrameMessage;
    if (native) listeners.get(EDITOR_CHANNEL.shell)!({}, { stamp, message: data });
    else window.dispatchEvent(new MessageEvent("message", { source: frame!, origin: CHAT_ORIGIN, data }));
    await flush();
  });
  const answers = () => down.filter((message) => message.botling === "taskOutput") as unknown as { botID: string; messageID: string; taskID: string; text: string; failed?: boolean }[];
  return { asked, ask, answers, onError, host: host_, unmount: () => act(async () => root.unmount()) };
}

/** The chat page's box for one opened line, fed with the host's answers as `entry.ts` feeds them. */
function openLine(task: TaskChipView) {
  const strip = taskChips("reply-1", [task]);
  document.body.append(strip);
  strip.querySelector<HTMLButtonElement>(".task-group")!.click();
  strip.querySelector<HTMLButtonElement>(".task-item")!.click();
  return strip.querySelector<HTMLElement>(".task-output")!;
}

for (const native of [true, false]) {
  const surface = native ? "native surface" : "iframe";

  it(`${surface}: the answer for every kind of line reaches the page that asked`, async () => {
    const view = await mount(native);
    try {
      for (const task of kinds) {
        const panel = openLine(task);
        expect(panel.textContent).toBe("Reading…");
        await view.ask("reply-1", task.id);
        const answer = view.answers().at(-1);
        expect(answer).toEqual({ botling: "taskOutput", botID: bot.id, messageID: "reply-1", taskID: task.id, text: `output of ${task.id}` });
        expect(editorMessageAllowed("down", answer)).toBe(true);
        taskOutput(answer!.messageID, answer!.taskID, answer!.text, answer!.failed);
        expect(panel.textContent).toBe(`output of ${task.id}`);
        document.body.querySelector(".task-chips")!.remove();
        resetTaskChips();
      }
    } finally { await view.unmount(); }
  });

  it(`${surface}: a failed read says so instead of reading forever, and the next read recovers`, async () => {
    const view = await mount(native);
    try {
      const panel = openLine(kinds[0]!);
      const read = async () => {
        await view.ask("reply-1", kinds[0]!.id);
        const answer = view.answers().at(-1)!;
        taskOutput(answer.messageID, answer.taskID, answer.text, answer.failed);
      };
      view.host.fails = true;
      await read();
      expect(panel.textContent).toBe("(couldn't read the output)");
      expect(view.onError).toHaveBeenCalled();
      view.host.fails = false;
      await read();
      expect(panel.textContent).toBe("output of routine:watch-1");
      // A later read that fails keeps the output already on screen.
      view.host.fails = true;
      await read();
      expect(panel.textContent).toBe("output of routine:watch-1");
    } finally { await view.unmount(); }
  });
}
