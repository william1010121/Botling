// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { PROTOCOL_VERSION, RequestEnvelope, type BotView, type ResultOf } from "../../src/contract";
import { EDITOR_CHANNEL, type EditorPacket } from "../../src/editor-host-wire";
import { editorBridge } from "../../src/preload/editor-bridge";
import { MainRegion } from "../../src/renderer/app/MainRegion";
import { CHAT_ORIGIN } from "../../src/renderer/chat-frame/protocol";
import { Client } from "../../src/renderer/client";
import { useFloatMemory, updateFloatMemory } from "../../src/renderer/FloatingChat";
import { openWorkflowChat } from "../../src/renderer/app/use-workflow-chat";
import { defaultMemory } from "../../src/renderer/floating-chat";
import { WorkspaceStore } from "../../src/renderer/store";

it("opens the workflow card over its parent without requesting focus, then restores the parent chat on collapse", async () => {
  const parent: BotView = { id: "project", name: "Project", role: "manager", avatar: "square", folder: "/work",
    phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };
  const plan = { id: "483f7122-52ae-48ec-a44a-b0761400ce45", steps: [{ title: "Test", description: "Check the outcome", engine: "claude" as const }] };
  const workflow: BotView = { ...parent, id: "workflow", name: "Coordinator", parent: parent.id,
    workflow: { startedAt: 1, review: { state: "pending", plan } } };
  const second: BotView = { ...workflow, id: "second", name: "Second workflow", working: true };
  const ended: BotView = { ...workflow, id: "ended", workflow: { startedAt: 1, endedAt: 2, outcome: "completed" } };
  const chatSend = vi.fn();
  const outsider: BotView = { ...workflow, id: "outsider", parent: "elsewhere" };
  const fetch = vi.fn(async (id = parent.id): Promise<ResultOf<"chat.snapshot">> => ({
    epoch: "test", seq: 0, bots: [parent, workflow, second, outsider, ended], imported: null, components: {},
    plugins: { plugins: [], broken: [], host: { running: false, problem: null }, secretsProblem: null },
    chat: { botId: id, messages: id === parent.id ? [{
      id: "card", role: "notice", time: "2026-12-02T00:00:00.000Z", text: "Goal", workflow: { subBotId: workflow.id, name: workflow.name },
    }, { id: "completed-card", role: "notice", time: "2026-12-02T00:01:00.000Z", text: "Completed",
      workflow: { subBotId: ended.id, name: ended.name } }] : [], running: null, live: [], runs: [], heads: null },
  }));
  const store = new WorkspaceStore(fetch);
  await store.select(parent.id);
  let respond: (message: unknown) => void = () => {};
  const controls = vi.fn();
  let releaseBegin: (() => void) | undefined;
  const staleId = "93490402-0aca-496d-a94f-a8313b255fce";
  const client = new Client({ protocol: PROTOCOL_VERSION, subscribe(fn) { respond = fn; return () => {}; },
    post(envelope) {
      const { id, cmd: command } = RequestEnvelope.parse(envelope);
      if (command.type === "chat.send") chatSend(command);
      const success = () => respond({ v: PROTOCOL_VERSION, id, ok: true, result: command.type === "workflow.control" ? { ok: true } : command.type === "chat.send" ? { turnId: "turn", messageId: "reply" } : { specs: [] } });
      if (command.type === "workflow.control") {
        controls(command);
        if (command.planId === staleId) {
          queueMicrotask(() => respond({ v: PROTOCOL_VERSION, id, ok: false, error: { code: "conflict", message: "This workflow plan is no longer current." } }));
          return;
        }
        if (command.action === "begin") { releaseBegin = success; return; }
      }
      queueMicrotask(success);
    },
  });
  const listeners = new Map<string, (event: unknown, packet: unknown) => void>();
  const send = vi.fn();
  const bridge = editorBridge({ on: (channel, listener) => listeners.set(channel, listener), send }, "shell");
  vi.stubGlobal("botling", { editorHost: bridge });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const measure = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 900, 720));
  const focus = vi.spyOn(HTMLElement.prototype, "focus");
  const host = document.createElement("div");
  host.className = "shell";
  document.body.append(host);
  const root = createRoot(host);
  const stamp = { surfaceId: "surface", documentGeneration: "document" };
  const deliver = (message: EditorPacket["message"]) => listeners.get(EDITOR_CHANNEL.shell)!({}, { stamp, message });
  const packets = () => send.mock.calls.filter(([channel]) => channel === EDITOR_CHANNEL.down).map(([, packet]) => packet.message);
  const fail = vi.fn();
  try {
    function Shell() { return createElement(MainRegion, {
      client, store, view: store.getView(), bot: parent, tab: null, storageOn: false, topBar: null, alerts: null, storagePage: null, workerBar: null, errorBar: null,
      paneOpen: false, noteKey: null, noteOpen: false, noteDocked: false, noteArea: () => null, openNoteChat() {}, stripLine: "", floatMemory: useFloatMemory(),
      runBuiltin() {}, ask() {}, fail, setError() {}, askAbout: null, setAskAbout() {},
    }); }
    await act(async () => root.render(createElement(Shell)));
    await act(async () => listeners.get(EDITOR_CHANNEL.bound)!({}, stamp));
    const statePacket = packets().find(packet => packet.botling === "state");
    expect(statePacket?.state.workflowDock?.map((item: { id: string }) => item.id)).toEqual([workflow.id, second.id]);
    await act(async () => deliver({ botling: "action", action: { type: "workflowOpen", botID: parent.id, coordinatorID: outsider.id } }));
    expect(host.querySelector("iframe.workflow-parent-chat")).toBeNull();
    const begin = { type: "workflowControl", botID: parent.id, coordinatorID: workflow.id, action: "begin", planId: plan.id } as const;
    await act(async () => {
      deliver({ botling: "action", action: { ...begin, coordinatorID: outsider.id } });
      deliver({ botling: "action", action: { ...begin, coordinatorID: second.id } });
      expect(controls).not.toHaveBeenCalled();
      deliver({ botling: "action", action: { ...begin, planId: staleId } });
    });
    expect(fail).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("no longer current") }));
    fail.mockClear();
    controls.mockClear();
    await act(async () => {
      deliver({ botling: "action", action: begin });
      deliver({ botling: "action", action: begin });
    });
    expect(controls).toHaveBeenCalledExactlyOnceWith({
      type: "workflow.control", botId: parent.id, subBotId: workflow.id, action: "begin", planId: plan.id,
    });
    await act(async () => deliver({ botling: "action", action: { type: "workflowCard", action: "open", botID: parent.id, messageID: "card" } }));
    expect(store.getView().chat?.botId).toBe(parent.id);
    expect(host.querySelector("iframe.workflow-parent-chat")).toBeTruthy();
    expect(host.querySelector("#chat-frame")?.getAttribute("data-float-place")).toBe("workflow");
    expect(packets()).toContainEqual(expect.objectContaining({ botling: "state", state: expect.objectContaining({ botID: workflow.id }) }));
    expect(packets()).toContainEqual(expect.objectContaining({ botling: "floatChrome", chrome: expect.objectContaining({ name: workflow.name }) }));
    expect(packets()).not.toContainEqual(expect.objectContaining({ botling: "focus" }));
    expect(focus).not.toHaveBeenCalled();
    const stop = { ...begin, action: "stop" } as const;
    const parentFrame = host.querySelector<HTMLIFrameElement>("iframe.workflow-parent-chat")!;
    const cancelFromParent = () => window.dispatchEvent(new MessageEvent("message", {
      source: parentFrame.contentWindow, origin: CHAT_ORIGIN, data: { botling: "action", action: stop },
    }));
    await act(async () => {
      cancelFromParent();
      cancelFromParent();
      expect(controls).toHaveBeenCalledTimes(1);
      releaseBegin!();
    });
    expect(controls).toHaveBeenCalledTimes(2);
    expect(controls).toHaveBeenLastCalledWith({
      type: "workflow.control", botId: parent.id, subBotId: workflow.id, action: "stop", planId: plan.id,
    });
    expect(fail).not.toHaveBeenCalled();
    await act(async () => deliver({ botling: "floatAct", act: "collapse" }));
    expect(host.querySelector("iframe.workflow-parent-chat")).toBeNull();
    expect(host.querySelector("#chat-frame")?.getAttribute("data-float-place")).toBeNull();
    expect(packets().filter(p => p.botling === "state").at(-1)?.state.botID).toBe(parent.id);
    await act(async () => deliver({ botling: "action", action: { type: "workflowOpen", botID: parent.id, coordinatorID: second.id } }));
    expect(store.getView().chat?.botId).toBe(parent.id);
    expect(host.querySelector("#chat-frame")?.getAttribute("data-float-place")).toBe("workflow");
    expect(packets().filter(packet => packet.botling === "state").at(-1)?.state.botID).toBe(second.id);
    await act(async () => deliver({ botling: "floatAct", act: "dock" }));
    const parentChat = host.querySelector("iframe.workflow-parent-chat")!;
    const divider = parentChat.nextElementSibling;
    expect(divider?.getAttribute("role")).toBe("separator");
    const childChat = host.querySelector<HTMLElement>("#chat-frame")!;
    expect(divider?.nextElementSibling).toBe(childChat);
    measure.mockImplementation(function (this: HTMLElement) {
      return this === childChat ? new DOMRect(520, 0, 380, 720) : new DOMRect(0, 0, 520, 720);
    });
    const pointer = (type: string, x: number) => divider!.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, buttons: 1 }));
    pointer("pointerdown", 520);
    pointer("pointermove", 440);
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    expect(host.style.getPropertyValue("--workflow-chat-w")).toBe("460px");
    pointer("pointerup", 440);
    await act(async () => deliver({ botling: "floatAct", act: "collapse" }));
    expect(divider!.isConnected).toBe(false);
    host.style.removeProperty("--workflow-chat-w");
    await act(async () => { openWorkflowChat(store, workflow.id, fail); });
    expect(host.querySelector("iframe.workflow-parent-chat")?.nextElementSibling?.getAttribute("role")).toBe("separator");
    expect(host.style.getPropertyValue("--workflow-chat-w")).toBe("460px");
    await act(async () => deliver({ botling: "floatAct", act: "collapse" }));
    await act(async () => deliver({ botling: "action", action: { type: "workflowCard", action: "open", botID: parent.id, messageID: "completed-card" } }));
    expect(packets().filter(packet => packet.botling === "state").at(-1)?.state.botID).toBe(ended.id);
    await act(async () => deliver({ botling: "action", action: { type: "send", text: "Continue the analysis" } }));
    expect(chatSend).toHaveBeenCalledExactlyOnceWith({ type: "chat.send", botId: ended.id, text: "Continue the analysis" });
  } finally {
    await act(async () => root.unmount());
    updateFloatMemory(defaultMemory);
    localStorage.removeItem("botling.workflowChatWidth");
    host.remove();
    measure.mockRestore();
    focus.mockRestore();
    vi.unstubAllGlobals();
  }
});
