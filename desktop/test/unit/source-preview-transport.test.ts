// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { BotView, Command } from "../../src/contract";
import { EDITOR_CHANNEL, editorMessageAllowed, type EditorPacket } from "../../src/editor-host-wire";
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
    const base = { type: "componentCommand", messageID: "message", index: 0, command: "pwd", folder: "/work", force: true };
    const deliver = async (fields: Record<string, unknown>, validWire: boolean, run: boolean, ack?: string) => {
      const message = { botling: "action", action: { ...base, ...fields } };
      expect(editorMessageAllowed("up", message)).toBe(validWire);
      request.mockClear();
      onAsk.mockClear();
      down.length = 0;
      await act(async () => {
        if (transport === "native") ipc.get(EDITOR_CHANNEL.shell)!({}, { stamp, message });
        else window.dispatchEvent(new MessageEvent("message", { source: frame, origin: CHAT_ORIGIN, data: message }));
      });
      expect(request.mock.calls).toEqual(run ? [[component]] : []);
      expect(onAsk).toHaveBeenCalledTimes(run ? 1 : 0);
      expect(down.filter(m => (m as { botling: string }).botling === "previewReply"))
        .toEqual(ack ? [{ botling: "previewReply", request: ack }] : []);
      expect(onError).not.toHaveBeenCalled();
    };
    const sourceChat = { botId: "B", subagentId: null };
    const send = (ordinal: number, active: boolean) => {
      const id = "00000000-0000-4000-8000-00000000000" + ordinal;
      return deliver({ sourceChat, previewRequest: id }, true, active, id);
    };
    await act(async () => store.select("C"));
    await send(1, false);
    await act(async () => store.select("B"));
    await act(async () => store.watch({ owner: "B", id: "worker", title: "worker", status: "running", type: null,
      model: null, prompt: "", steps: [], result: null, startedAt: "2026-11-01T00:00:00Z", endedAt: null }));
    await send(2, false);
    await act(async () => store.watch(null));
    await send(3, true);
    await deliver({}, true, true);
    const id = "00000000-0000-4000-8000-000000000004";
    for (const fields of [
      { sourceChat }, { previewRequest: id }, { previewRequest: undefined }, { sourceChat: undefined },
      { sourceChat, previewRequest: undefined }, { sourceChat, previewRequest: null }, { sourceChat, previewRequest: "" },
      { sourceChat, previewRequest: "invalid" }, { sourceChat: undefined, previewRequest: id },
      ...[null, [], {}, { botId: "B" }, { botId: "", subagentId: null }, { ...sourceChat, extra: 1 },
        { botId: "B", subagentId: 1 }, { botId: "B", subagentId: "worker" }].map(source => ({ sourceChat: source, previewRequest: id })),
    ]) await deliver(fields, false, false);
    await deliver({ sourceChat: { botId: "B/worker", subagentId: "worker" }, previewRequest: id }, true, false, id);
  } finally {
    await act(async () => root.unmount());
    element.remove();
    vi.unstubAllGlobals();
  }
});


it("dispatches scoped workflow starts and deduplicates an in-flight workflow card control", async () => {
  const bot: BotView = { id: "B", name: "Bot", role: "manager", avatar: "square", folder: "/w", phase: "awake",
    working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude", "codex"], job: null, subagentRows: [] };
  const messageId = "workflow-card";
  const child = { ...bot, id: "W", parent: "B", workflow: { startedAt: 1 } };
  const store = new WorkspaceStore(async (botId = "B") => ({
    epoch: "e", seq: 1, bots: [bot, { ...bot, id: "C" }, child], imported: null, components: {},
    plugins: { plugins: [], broken: [], host: { running: false, problem: null }, secretsProblem: null },
    chat: { botId, messages: [{
      id: messageId, role: "notice", text: "Check results", time: "2026-12-02T00:00:00Z",
      workflow: { subBotId: child.id, name: "Check results" },
    }], running: null, live: [], runs: [],
    heads: { engines: bot.heads, answerWith: "codex", rounds: null, handoffs: [], handoffsOn: false } },
  }));
  await store.select("B");
  const request = vi.fn(async (_command: Command) => ({ specs: [] }));
  const down: unknown[] = [];
  const ipc = new Map<string, (event: unknown, data: unknown) => void>();
  const stamp = { surfaceId: "workflow-surface", documentGeneration: "workflow-editor" };
  const bridge = editorBridge({ on: (ch, fn) => ipc.set(ch, fn), send(ch, packet) {
    if (ch === EDITOR_CHANNEL.down) down.push((packet as EditorPacket).message);
  } }, "shell");
  vi.stubGlobal("botling", { editorHost: bridge });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  const requestID = "00000000-0000-4000-8000-000000000001";
  const coordinator = { engine: "codex", model: "sol", effort: "high" };
  const deliver = async (action: Record<string, unknown>) => {
    const message = { botling: "action", action };
    expect(editorMessageAllowed("up", message)).toBe(true);
    await act(async () => ipc.get(EDITOR_CHANNEL.shell)!({}, { stamp, message }));
  };
  const send = (botID: string, text: string) => deliver({ type: "send", botID, text, requestID, coordinator });
  try {
    await act(async () => root.render(createElement(ChatFrame, { client: { request } as unknown as Client,
      store, onAsk: vi.fn(), onSent: vi.fn(), onError: vi.fn() })));
    await act(async () => ipc.get(EDITOR_CHANNEL.bound)!({}, stamp));
    expect(down).toContainEqual(expect.objectContaining({
      botling: "state", state: expect.objectContaining({ workflowEnabled: true, workflowDefaultEngine: "codex" }),
    }));
    request.mockClear();
    await send("B", "/workflow");
    expect(request).not.toHaveBeenCalled();
    await send("C", "/workflow Check results");
    expect(request).not.toHaveBeenCalled();
    await send("B", "/workflow Check results");
    expect(request.mock.calls).toEqual([[{ type: "workflow.start", botId: "B", goal: "Check results", requestId: requestID, coordinator }]]);
    expect(down).toContainEqual({ botling: "composerResult", requestID, ok: true });

    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    request.mockClear();
    request.mockImplementationOnce(async () => { await held; return { specs: [] }; });
    const stop = { type: "workflowCard", botID: "B", messageID: messageId, action: "stop" };
    try {
      await deliver(stop);
      await deliver(stop);
      expect(request.mock.calls).toEqual([[{ type: "workflow.control", botId: "B", subBotId: child.id, action: "stop" }]]);
    } finally { await act(async () => release()); }
    await deliver(stop);
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    element.remove();
    vi.unstubAllGlobals();
  }
});
