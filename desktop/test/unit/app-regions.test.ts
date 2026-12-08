// @vitest-environment jsdom
// App is cut into hooks and regions (renderer/app/): a change of the view re-renders them in place. The chat column, its header, the switch
// bar and the page's shell keep their DOM nodes (a remount would flicker), and what changed is drawn into those same nodes.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { settingsView } from "../../src/core/settings";
import { App } from "../../src/renderer/App";
import { Alerts } from "../../src/renderer/app/Alerts";
import type { Client } from "../../src/renderer/client";
import { WorkspaceStore, type WorkspaceView } from "../../src/renderer/store";
import type { BotView } from "../../src/contract";

const BOT = "B0000000-0000-4000-8000-000000000001";
const bot: BotView = { id: BOT, name: "Site", role: "manager", avatar: "square", folder: "/w", phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  localStorage.clear();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

function fakeClient(): Client & { request: ReturnType<typeof vi.fn> } {
  return { request: vi.fn(async () => ({ result: null })), onEvent: () => () => {} } as unknown as Client & { request: ReturnType<typeof vi.fn> };
}

async function mountApp(first: BotView) {
  localStorage.setItem("botling.mainWhiteboard", "0");
  const backingStore = new WorkspaceStore(async () => { throw new Error("Unexpected snapshot"); });
  const chat = { botId: first.id, messages: [], running: null, live: [] };
  let view: WorkspaceView = { ...backingStore.getView(), ready: true, bots: [first], settings: settingsView({}), plugins: null, chat };
  const listeners = new Set<() => void>();
  const store = {
    getView: () => view,
    getChatView: () => view,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    subscribeChat: () => () => {},
    showBoard: () => {},
    chatPane: () => backingStore.chatPane(),
  } as unknown as WorkspaceStore;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await act(async () => root.render(createElement(App, { client: fakeClient(), store })));
  cleanups.push(async () => { await act(async () => root.unmount()); host.remove(); });
  const push = async (next: Partial<WorkspaceView>) => {
    view = { ...view, ...next };
    await act(async () => { for (const listener of [...listeners]) listener(); });
  };
  return { host, push };
}

describe("App's regions re-render in place", () => {
  it("keeps the shell, chat column, header and switch bar nodes when the bot's state changes", async () => {
    const { host, push } = await mountApp(bot);
    const nodes = () => [".shell", ".chat-pane", ".chat-column", ".chat-header", ".board-switch-bar", ".board-switch"].map((selector) => host.querySelector(selector));
    const before = nodes();
    expect(before.every((node) => node !== null)).toBe(true);
    const status = host.querySelector(".chat-status")!;
    const said = status.textContent;
    await push({ bots: [{ ...bot, working: true }] });
    nodes().forEach((node, index) => expect(node, `node ${index}`).toBe(before[index]));
    expect(host.querySelector(".chat-status")).toBe(status);
    expect(status.textContent).not.toBe(said);
  });

  it("draws a bot's problem into the alert lines of the same column without rebuilding it", async () => {
    const { host, push } = await mountApp(bot);
    const column = host.querySelector(".chat-column");
    expect(host.querySelector(".chat-column > .banner")).toBeNull();
    await push({ bots: [{ ...bot, problem: "Claude is not signed in." }] });
    expect(host.querySelector(".chat-column")).toBe(column);
    expect(host.querySelector(".chat-column > .banner")?.textContent).toBe("Claude is not signed in.");
  });
});

describe("Alerts", () => {
  it("draws the core swap, the problem and the rounds line, and Stop now asks the core to stop the rounds", async () => {
    const client = fakeClient();
    const defaults = new WorkspaceStore(async () => { throw new Error("Unexpected snapshot"); }).getView();
    const chat = { botId: BOT, messages: [], running: null, live: [], heads: { rounds: { text: "Review round 1 of 2" } } } as unknown as WorkspaceView["chat"];
    const view: WorkspaceView = { ...defaults, coreSwap: "draining" };
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    cleanups.push(async () => { await act(async () => root.unmount()); host.remove(); });
    await act(async () => root.render(createElement(Alerts, { client, view, bot: { ...bot, problem: "Offline" }, chat, fail: () => {} })));
    expect(host.querySelector(".core-swap")?.getAttribute("data-phase")).toBe("draining");
    expect(host.querySelector(".banner")?.textContent).toBe("Offline");
    expect(host.querySelector(".rounds-bar span")?.textContent).toBe("Review round 1 of 2");
    await act(async () => { host.querySelector<HTMLButtonElement>(".rounds-bar button")!.click(); });
    expect(client.request).toHaveBeenCalledWith({ type: "rounds.stop", botId: BOT });
  });
});
