// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { BotView, ResultOf } from "../../src/contract";
import { settingsView } from "../../src/core/settings";
import { EDITOR_CHANNEL, type EditorPacket } from "../../src/editor-host-wire";
import { editorBridge } from "../../src/preload/editor-bridge";
import { App } from "../../src/renderer/App";
import { updateFloatMemory } from "../../src/renderer/FloatingChat";
import { defaultMemory } from "../../src/renderer/floating-chat";
import { WorkspaceStore } from "../../src/renderer/store";
import { fakeClient } from "../helpers/typed-fakes";

it("keeps the project's worker wall and its workflow dock together through both entry points, resizing and reopening", async () => {
  const project: BotView = { id: "project", name: "Project", role: "manager", avatar: "square", folder: "/work",
    phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };
  const group = { id: "batch", title: "Batch" };
  const workflow: BotView = { ...project, id: "workflow", name: "Batch", parent: project.id, workflow: { startedAt: 1 },
    subagentRows: ["a", "b", "c", "d"].map(id => ({ id, title: id, prompt: id, status: "running", head: "claude", group,
      startedAt: 1, settled: false, endedAt: null, unsettledAt: null })) };
  const store = new WorkspaceStore(async (id = project.id): Promise<ResultOf<"chat.snapshot">> => ({
    epoch: "fixture", seq: 0, bots: [project, workflow], imported: null, settings: settingsView({railCollapsed: false}),
    components: {}, plugins: { plugins: [], broken: [], host: { running: false, problem: null }, secretsProblem: null },
    chat: { botId: id, messages: [], running: null, live: [], runs: [], heads: null },
  }));
  await store.select(project.id);
  const request = vi.fn(async (cmd: { type: string } & Record<string, unknown>) => cmd.type === "subagent.view"
    ? { subagent: { id: cmd.subagentId, steps: [], messages: [] } } : { specs: [] });
  const client = fakeClient(request);
  const listeners = new Map<string, (event: unknown, packet: unknown) => void>();
  const bridge = editorBridge({ on: (key, fn) => listeners.set(key, fn), send() {} }, "shell");
  vi.stubGlobal("botling", { editorHost: bridge });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const stamp = { surfaceId: "surface", documentGeneration: "document" };
  const deliver = (message: EditorPacket["message"]) => listeners.get(EDITOR_CHANNEL.shell)!({}, { stamp, message });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const click = async (selector: string) => {
    const button = host.querySelector<HTMLButtonElement>(selector);
    expect(button, selector).toBeTruthy();
    await act(async () => button!.click());
  };
  const geometry = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, 0, this.id === "chat-frame" ? 380 : this.matches(".wkov-main") ? 750 : 0, 720);
  });
  try {
    await act(async () => root.render(createElement(App, { client, store })));
    await act(async () => listeners.get(EDITOR_CHANNEL.bound)!({}, stamp));
    await click(".sbn-split-name");
    await act(async () => deliver({ botling: "floatAct", act: "dock" }));
    await click(".rail-wk-job.many .rail-wk-open");
    const wall = host.querySelector(".workflow-docked > .wkov-main");
    expect(wall).toBeTruthy();
    expect(store.selected).toBe(project.id);
    expect(wall!.querySelectorAll(".wkov-detail.pane")).toHaveLength(4);
    expect(request).toHaveBeenCalledWith({ type: "subagent.view", botId: workflow.id, subagentId: "d" });
    const handle = host.querySelector<HTMLElement>('.workflow-docked > [data-column="workflowChat"]')!;
    const pointer = (type: string, clientX: number) => handle.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX, buttons: 1 }));
    pointer("pointerdown", 750);
    pointer("pointermove", 530);
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    pointer("pointerup", 530);
    const shell = handle.closest<HTMLElement>(".shell")!;
    expect(shell.style.getPropertyValue("--workflow-chat-w")).toBe("600px");
    await act(async () => deliver({ botling: "floatAct", act: "collapse" }));
    expect(handle.isConnected).toBe(false);
    expect(wall!.isConnected).toBe(true);
    shell.style.removeProperty("--workflow-chat-w");
    await click(".sbn-split-name");
    expect(host.querySelector(".workflow-docked > .wkov-main")).toBe(wall);
    expect(shell.style.getPropertyValue("--workflow-chat-w")).toBe("600px");
    await click(".rail-wk-all");
    expect(host.querySelector(".workflow-docked .wkov-wall")?.children).toHaveLength(4);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    geometry.mockRestore();
    updateFloatMemory(defaultMemory);
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});
