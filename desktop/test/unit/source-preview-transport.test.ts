// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { BotView, Command } from "../../src/contract";
import { EDITOR_CHANNEL, type EditorPacket } from "../../src/editor-host-wire";
import { editorBridge } from "../../src/preload/editor-bridge";
import { ChatFrame } from "../../src/renderer/chat-frame/ChatFrame";
import { CHAT_ORIGIN } from "../../src/renderer/chat-frame/protocol";
import type { Client } from "../../src/renderer/client";
import { WorkspaceStore } from "../../src/renderer/store";

it.each(["native", "iframe"])("%s receives a source preview only in its original bot and chat", async transport => {
  const bot: BotView = { id: "B", name: "bot", role: "manager", avatar: "square", folder: "/w", phase: "awake",
    working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };
  const store = new WorkspaceStore(async (botId = "B") => ({ epoch: "e", seq: 1, bots: [bot, { ...bot, id: "C" }], imported: null, components: {},
    plugins: { plugins: [], broken: [], host: { running: false, problem: null }, secretsProblem: null },
    chat: { botId, messages: [], running: null, live: [], runs: [], heads: null } }));
  await store.select("B");
  const component = { type: "component.command", botId: "B", messageId: "message", index: 0, command: "pwd", folder: "/work", force: true };
  const request = vi.fn(async (command: Command) => command.type === "plugins.web" ? { specs: [] }
    : { needsApproval: { command: "pwd", folder: "/work", detail: null, card: "chart" } });
  const onAsk = vi.fn((_view, _command, done) => done(false));
  const onError = vi.fn();
  const down: unknown[] = [];
  const ipc = new Map<string, (event: unknown, data: unknown) => void>();
  const stamp = { surfaceId: "surface", documentGeneration: "document" };
  const bridge = editorBridge({ on: (ch, fn) => ipc.set(ch, fn), send(ch, packet) {
    if (ch === EDITOR_CHANNEL.down) down.push((packet as EditorPacket).message);
  } }, "shell");
  vi.stubGlobal("botling", transport === "native" ? { editorHost: bridge } : undefined);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  try {
    await act(async () => root.render(createElement(ChatFrame, { client: { request } as unknown as Client,
      store, onAsk, onSent: vi.fn(), onError })));
    const frame = element.querySelector("iframe")?.contentWindow;
    if (frame) vi.spyOn(frame, "postMessage").mockImplementation(message => { down.push(message); });
    if (transport === "native") await act(async () => ipc.get(EDITOR_CHANNEL.bound)!({}, stamp));
    const send = async (ordinal: number, active: boolean) => {
      const id = "00000000-0000-4000-8000-00000000000" + ordinal;
      const message = { botling: "action", action: { type: "componentCommand", messageID: "message", index: 0, command: "pwd",
        folder: "/work", force: true, sourceChat: { botId: "B", subagentId: null }, previewRequest: id } };
      request.mockClear();
      onAsk.mockClear();
      down.length = 0;
      await act(async () => {
        if (transport === "native") ipc.get(EDITOR_CHANNEL.shell)!({}, { stamp, message });
        else window.dispatchEvent(new MessageEvent("message", { source: frame, origin: CHAT_ORIGIN, data: message }));
      });
      expect(request.mock.calls).toEqual(active ? [[component]] : []);
      expect(onAsk).toHaveBeenCalledTimes(active ? 1 : 0);
      expect(down.filter(m => (m as { botling: string }).botling === "previewReply")).toEqual([{ botling: "previewReply", request: id }]);
      expect(onError).not.toHaveBeenCalled();
    };
    await act(async () => store.select("C"));
    await send(1, false);
    await act(async () => store.select("B"));
    await act(async () => store.watch({ owner: "B", id: "worker", title: "worker", status: "running", type: null,
      model: null, prompt: "", steps: [], result: null, startedAt: "2026-11-01T00:00:00Z", endedAt: null }));
    await send(2, false);
    await act(async () => store.watch(null));
    await send(3, true);
  } finally {
    await act(async () => root.unmount());
    element.remove();
    vi.unstubAllGlobals();
  }
});
