// @vitest-environment jsdom
// The app page in the compact chrome (part A): no right column by default (its contents are the bot card under "botling ▾"), the column back
// with the `rightPanelPinned` pref, the thin strip with the full title bar over it ("Auto-hide"), or the full bar alone ("Always shown").
// jsdom only: no window, no focus taken.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { settingsView } from "../../src/core/settings";
import { App } from "../../src/renderer/App";
import type { Client } from "../../src/renderer/client";
import { WorkspaceStore, type WorkspaceView } from "../../src/renderer/store";
import type { BotView, SettingsView } from "../../src/contract";
import type { WebChrome } from "../../src/renderer/app-shared";

const BOT = "B0000000-0000-4000-8000-000000000001";
const bot: BotView = { id: BOT, name: "Site", role: "manager", avatar: "square", folder: "/w", phase: "awake", working: false, approvals: 1, unread: 2, subagents: 0, problem: null, heads: ["claude", "codex"], job: null, subagentRows: [] };

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  localStorage.clear();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

let lastRequest: ReturnType<typeof vi.fn> = vi.fn();
/** Changes the last page's view and tells the page (a snapshot from the core). */
let setView: (change: Partial<WorkspaceView>) => Promise<void> = async () => {};
async function page(settings: SettingsView, { bots = [bot], botId = BOT, web, waiting }: { bots?: BotView[]; botId?: string; web?: WebChrome; waiting?: WorkspaceView["waiting"] } = {}): Promise<HTMLElement> {
  localStorage.setItem("botling.mainWhiteboard", "0");
  const backingStore = new WorkspaceStore(async () => { throw new Error("Unexpected snapshot"); });
  const defaults = backingStore.getView();
  let view: WorkspaceView = { ...defaults, ready: true, bots, settings, plugins: null, chat: { botId, messages: [], running: null, live: [] }, ...(waiting ? { waiting } : {}) };
  const listeners = new Set<() => void>();
  const store = { getView: () => view, getChatView: () => view, subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    subscribeChat: () => () => {}, showBoard: () => {}, chatPane: () => backingStore.chatPane() } as unknown as WorkspaceStore;
  setView = (change) => act(async () => { view = { ...view, ...change }; for (const listener of listeners) listener(); });
  // A bot's own settings page asks for `bot.settings`: refused here, so the page draws only its problem line (no engine rows to fake).
  lastRequest = vi.fn(async (command: { type: string }) => { if (command.type === "bot.settings") throw new Error("no bot settings in this test"); return { result: null, plugins: [], specs: [] }; });
  const client = { request: lastRequest, onEvent: () => () => {} } as unknown as Client;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await act(async () => root.render(createElement(App, { client, store, web })));
  cleanups.push(async () => { await act(async () => root.unmount()); host.remove(); });
  return host;
}
/** The right column's `settings.set` changes the page sent, in order. */
const changes = () => lastRequest.mock.calls.map(([command]) => command as { type: string; change?: { key: string; value: unknown } })
  .filter((command) => command.type === "settings.set" && command.change?.key.startsWith("rightPanel")).map((command) => command.change);

describe("the app page's chrome", () => {
  it("has no right column by default: the bot card is under the bot's name in the title bar", async () => {
    const host = await page(settingsView({}));
    expect(host.querySelector("aside.detail-panel")).toBeNull();
    expect(host.querySelector(".botcard-trigger")).not.toBeNull();
  });

  it("brings the right column back when the pref pins it, and the column's pin button unpins it", async () => {
    const host = await page(settingsView({ rightPanelPinned: true }));
    expect(host.querySelector("aside.detail-panel")).not.toBeNull();
    expect(host.querySelector("aside.detail-panel .detail-unpin")).not.toBeNull();
  });

  it("shows the thin strip (the bot, its status, what needs you) over a full bar that opens on hover, by default", async () => {
    const host = await page(settingsView({}));
    const bar = host.querySelector<HTMLElement>(".topbar")!;
    expect(bar.dataset.mode).toBe("auto");
    expect(bar.dataset.open).toBe("0");
    expect(bar.querySelector(".topbar-strip .strip-name")?.textContent).toBe("Site");
    expect(bar.querySelector(".topbar-strip .attn-chip[data-kind='waiting']")).not.toBeNull();
    expect(bar.querySelector(".topbar-strip .strip-count")?.textContent).toBe("2 unread");
  });

  it("with 'Always shown' keeps the full bar in the flow and draws no strip", async () => {
    const host = await page(settingsView({ titleBar: "always" }));
    const bar = host.querySelector<HTMLElement>(".topbar")!;
    expect(bar.dataset.mode).toBe("always");
    expect(bar.dataset.open).toBe("1");
    expect(bar.querySelector(".topbar-strip")).toBeNull();
    expect(bar.querySelector(".topbar-chips .attn-chip[data-kind='waiting']")).not.toBeNull();
  });

  it("keeps the engines, the tabs and the globe in the full bar", async () => {
    const host = await page(settingsView({ titleBar: "always" }));
    expect(host.querySelectorAll(".topbar-full .engine-dot")).toHaveLength(2);
    expect(host.querySelector(".topbar-full .board-switch")).not.toBeNull();
  });

  it("pins the bot card's contents as the right column (and unfolds a folded column first)", async () => {
    let host = await page(settingsView({}));
    await act(async () => host.querySelector<HTMLButtonElement>(".botcard-trigger")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>(".botcard .bc-pin")!.click());
    expect(changes()).toEqual([{ key: "rightPanelPinned", value: true }]);
    expect(host.querySelector(".botcard")).toBeNull();
    host = await page(settingsView({ rightPanelCollapsed: true }));
    await act(async () => host.querySelector<HTMLButtonElement>(".botcard-trigger")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>(".botcard .bc-pin")!.click());
    expect(changes()).toEqual([{ key: "rightPanelCollapsed", value: false }, { key: "rightPanelPinned", value: true }]);
  });

  it("unpins the column from its pin button", async () => {
    const host = await page(settingsView({ rightPanelPinned: true }));
    await act(async () => host.querySelector<HTMLButtonElement>("aside.detail-panel .detail-unpin")!.click());
    expect(changes()).toEqual([{ key: "rightPanelPinned", value: false }]);
  });

  it("names a sub bot once: its title, then a bare ▾ for the bot card", async () => {
    const parent: BotView = { ...bot, id: "B0000000-0000-4000-8000-000000000002", name: "Project" };
    const sub: BotView = { ...bot, name: "Release", parent: parent.id } as BotView;
    const host = await page(settingsView({ titleBar: "always" }), { bots: [parent, sub] });
    const title = host.querySelector(".topbar-full .chat-title")!;
    expect(title.querySelector(".chat-sub-bot")?.textContent).toBe("Release");
    expect(title.querySelector(".botcard-trigger .botcard-name")).toBeNull();
    expect(title.querySelector(".botcard-trigger")?.getAttribute("aria-label")).toBe("Release Bot card");
  });

  it("in Botling Web offers no 'Pin as right panel' (it has no column) and draws no column even with the pref", async () => {
    const host = await page(settingsView({ rightPanelPinned: true }), { web: { railFooter: null } });
    expect(host.querySelector("aside.detail-panel")).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>(".botcard-trigger")!.click());
    expect(host.querySelector(".botcard")).not.toBeNull();
    expect(host.querySelector(".botcard .bc-pin")).toBeNull();
  });

  it("⌃⌘I (and the chat's rightPanel command) opens and closes the bot card when no column is pinned, and changes no setting", async () => {
    const host = await page(settingsView({}));
    const command = () => act(async () => { window.dispatchEvent(new CustomEvent("botling:chat-command", { detail: "rightPanel" })); });
    await command();
    expect(host.querySelector(".botcard")).not.toBeNull();
    await command();
    expect(host.querySelector(".botcard")).toBeNull();
    expect(changes()).toEqual([]);
  });

  it("⌃⌘I folds the pinned column instead", async () => {
    const host = await page(settingsView({ rightPanelPinned: true }));
    await act(async () => { window.dispatchEvent(new CustomEvent("botling:chat-command", { detail: "rightPanel" })); });
    expect(changes()).toEqual([{ key: "rightPanelCollapsed", value: true }]);
    expect(host.querySelector(".botcard")).toBeNull();
  });

  it("leaves the bot's settings page when the card closes: it opens again on the overview", async () => {
    const host = await page(settingsView({}));
    await act(async () => host.querySelector<HTMLButtonElement>(".botcard-trigger")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>(".botcard .bc-head .detail-settings")!.click());
    expect(host.querySelector(".botcard .bc-settings")).not.toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>(".botcard-trigger")!.click());
    expect(host.querySelector(".botcard")).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>(".botcard-trigger")!.click());
    expect(host.querySelector(".botcard .bc-now")).not.toBeNull();
    expect(host.querySelector(".botcard .bc-settings")).toBeNull();
  });

  it("counts on the strip only the open questions of the bot on screen", async () => {
    const other = "B0000000-0000-4000-8000-000000000003";
    const host = await page(settingsView({}), { bots: [{ ...bot, approvals: 0 }, { ...bot, id: other, name: "Other", approvals: 0 }],
      waiting: { items: [{ botId: other, text: "Pick one", messageId: null }], doing: {} } });
    expect(host.querySelector(".topbar-strip .strip-name")?.textContent).toBe("Site");
    expect(host.querySelector(".topbar-strip .attn-chip[data-kind='waiting']")).toBeNull();
  });

  it("closes the bot card when another bot comes on screen", async () => {
    const other: BotView = { ...bot, id: "B0000000-0000-4000-8000-000000000004", name: "Other" };
    const host = await page(settingsView({}), { bots: [bot, other] });
    await act(async () => host.querySelector<HTMLButtonElement>(".botcard-trigger")!.click());
    expect(host.querySelector(".botcard")).not.toBeNull();
    await setView({ chat: { botId: other.id, messages: [], running: null, live: [] } });
    expect(host.querySelector(".chat-title .botcard-name")?.textContent).toBe("Other");
    expect(host.querySelector(".botcard")).toBeNull();
  });

  it("puts Add project and New bot in the bottom row's New menu, with the Plugins and Settings icons beside it", async () => {
    const host = await page(settingsView({}));
    const foot = host.querySelector(".rail-foot")!;
    expect(foot.querySelector(".rail-new-button")).not.toBeNull();
    expect(foot.querySelector('button[aria-label="Plugins"]')).not.toBeNull();
    expect(foot.querySelector('button[aria-label="Settings"]')).not.toBeNull();
    expect(foot.querySelector('button[aria-label="Quick settings"]')).not.toBeNull();
  });
});
