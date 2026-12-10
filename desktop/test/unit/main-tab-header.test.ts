// @vitest-environment jsdom
// The chat header's main-area tabs on the real App (plan W2): a plugin declaring a `mainTab` view gets a
// tab button beside Chat (and before Storage) for the bots its forRole names; pressing it keeps the choice for that bot
// (settings.json mainTabs), and the tab's frame takes the chat's place. Without such a plugin nothing changes.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../../src/renderer/App";
import { applySetting, settingsView } from "../../src/core/settings";
import type { BotView, PluginsView } from "../../src/contract";
import type { Client } from "../../src/renderer/client";
import { WorkspaceStore, type WorkspaceView } from "../../src/renderer/store";

const MAIN = "6A0B0000-0000-4000-8000-000000000002";
const PROJECT = "B0000000-0000-4000-8000-000000000001";
const bot = (id: string, role: BotView["role"], name: string): BotView => ({ id, name, role, avatar: "square", folder: "/w", phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] });
/** botling.board (pins only now: the Board it drew is gone). */
const boardPlugin = (enabled = true): PluginsView["plugins"][number] => ({ name: "botling.board", title: "Pins", version: "1.0.0", description: null, enabled, failure: null, installedFrom: null, builtIn: true, permissions: [], parts: ["web"], settings: [], commands: [], panels: [] });
const plugins: PluginsView = {
  plugins: [boardPlugin()], broken: [], host: { running: true, problem: null }, secretsProblem: null,
  mainTabs: [{ plugin: "board", id: "board.wall", title: "Wall", forRole: "main" }, { plugin: "git", id: "git.log", title: "Git", forRole: "project" }],
};

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); localStorage.clear(); (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false; });

async function render(botId: string, extra: Partial<WorkspaceView> = {}, whiteboard = false) {
  // The whiteboard off unless asked, as after picking Chat: this test is about the plugin tabs.
  localStorage.setItem("botling.mainWhiteboard", whiteboard ? "1" : "0");
  const backingStore = new WorkspaceStore(async () => { throw Error("Unexpected snapshot"); });
  const defaults = backingStore.getView();
  let view: WorkspaceView = { ...defaults, ready: true, bots: [bot(MAIN, "main", "Main bot"), bot(PROJECT, "manager", "Site")], settings: settingsView({}), plugins, chat: { botId, messages: [], running: null, live: [] }, ...extra };
  const listeners = new Set<() => void>();
  const subscribe = (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); };
  const store = { getView: () => view, getChatView: () => view, subscribe, subscribeChat: subscribe, chatPane: () => backingStore.chatPane() } as unknown as WorkspaceStore;
  const requests: any[] = [];
  const client = { request: vi.fn(async (command: any) => { requests.push(command); return command.type === "plugins.panel" ? { title: "Wall", source: "", settings: {} } : command.type === "card.page" ? { url: "botling-card://page/t" } : command.type === "storage.list" ? { items: [], artifacts: null } : command.type === "plugins.list" ? { plugins: [] } : { specs: [] }; }), onEvent: () => () => {} } as unknown as Client;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  await act(async () => root.render(createElement(App, { client, store })));
  cleanups.push(async () => { await act(async () => root.unmount()); host.remove(); });
  const update = async (next: Partial<WorkspaceView>) => { await act(async () => { view = { ...view, ...next }; listeners.forEach((fn) => fn()); }); };
  const buttons = () => [...host.querySelectorAll(".tab-track button")].map((button) => button.textContent);
  return { host, requests, update, buttons };
}

it("the main bot's menu offers the main tab, a project bot's the project tab; the header shows neither until it is in use", async () => {
  const main = await render(MAIN);
  // A plugin's tab stays out of the header until it is in use (opened, pinned or marked); the "More tabs" button lists it.
  expect(main.buttons()).toEqual(["Chat", "Storage"]);
  const project = await render(PROJECT);
  expect(project.buttons()).toEqual(["Chat", "Storage"]);
  const none = await render(PROJECT, { plugins: { ...plugins, mainTabs: [] } });
  expect(none.buttons()).toEqual(["Chat", "Storage"]);
});

it("pressing a tab keeps it for that bot, and its frame takes the chat's place; Chat goes back", async () => {
  const { host, requests, update } = await render(MAIN);
  await act(async () => host.querySelector<HTMLButtonElement>(".main-tab-more")!.click());
  await act(async () => host.querySelector<HTMLButtonElement>('[data-tab-group="other"] [data-arrange-key="board/board.wall"] .tab-arrange-name')!.click());
  expect(requests).toContainEqual({ type: "settings.set", change: { key: "mainTab", value: { botId: MAIN, tab: "board/board.wall" } } });
  // The core keeps it (settings.json); the next view says so.
  await update({ settings: { ...settingsView({}), mainTabs: { [MAIN]: "board/board.wall" } } });
  expect(host.querySelector('.tab-track [data-tab="board/board.wall"][aria-pressed=true]')).not.toBeNull();
  expect(host.querySelector(".chat-column")?.classList.contains("main-tab-on")).toBe(true);
  expect(host.querySelector(".main-tab")?.getAttribute("data-plugin")).toBe("board");
  expect(requests).toContainEqual({ type: "plugins.panel", name: "board", panel: "board.wall" });
  const chat = [...host.querySelectorAll<HTMLButtonElement>(".board-switch button")].find((button) => button.textContent === "Chat")!;
  expect(chat.getAttribute("aria-pressed")).toBe("false");
  await act(async () => chat.click());
  expect(requests).toContainEqual({ type: "settings.set", change: { key: "mainTab", value: { botId: MAIN, tab: null } } });
});

it("a tab remembered for a bot shows when its chat opens, in the whiteboard's place too", async () => {
  const { host } = await render(MAIN, { settings: { ...settingsView({}), mainTabs: { [MAIN]: "board/board.wall" } } }, true);
  expect(host.querySelector(".main-tab")).not.toBeNull();
  expect(host.querySelector(".chat-column")?.classList.contains("whiteboard-on")).toBe(false);
});

// botling.whiteboard's tab (plan W5) takes the place of the app page's own Whiteboard button and page while that plugin is on.
const board: PluginsView = { ...plugins, mainTabs: [{ plugin: "botling.whiteboard", id: "botling.whiteboard", title: "Whiteboard", icon: "people", forRole: "main" }] };

it("with botling.whiteboard on, its tab is the Whiteboard button (same place, same icon) and the app page's own is gone", async () => {
  const { host, buttons } = await render(MAIN, { plugins: board }, true);
  expect(buttons()).toEqual(["Chat", "Whiteboard", "Storage"]);
  const tab = host.querySelector<HTMLButtonElement>('.main-tab-switch[data-tab="botling.whiteboard/botling.whiteboard"]')!;
  expect(tab.className).toContain("whiteboard-switch");
  expect(tab.querySelector("svg")).not.toBeNull();
  // The main bot opens on it unless Chat or Storage was picked last (the choice the page kept for its own whiteboard goes on).
  expect(host.querySelector(".main-tab")?.getAttribute("data-plugin")).toBe("botling.whiteboard");
  expect(host.querySelector(".whiteboard")).toBeNull();
  expect(tab.getAttribute("aria-pressed")).toBe("true");
  expect(host.querySelector(".chat-column")?.className).toContain("main-tab-on");
});

it("picking Chat keeps Chat for the next start; picking the Whiteboard tab again keeps the tab", async () => {
  const { host, requests, update } = await render(MAIN, { plugins: board }, true);
  const chat = [...host.querySelectorAll<HTMLButtonElement>(".board-switch button")].find((button) => button.textContent === "Chat")!;
  await act(async () => chat.click());
  expect(localStorage.getItem("botling.mainWhiteboard")).toBe("0");
  await update({});
  expect(host.querySelector(".main-tab")).toBeNull();
  expect(chat.getAttribute("aria-pressed")).toBe("true");
  const tab = host.querySelector<HTMLButtonElement>(".main-tab-switch.whiteboard-switch")!;
  await act(async () => tab.click());
  expect(localStorage.getItem("botling.mainWhiteboard")).toBe("1");
  expect(requests).toContainEqual({ type: "settings.set", change: { key: "mainTab", value: { botId: MAIN, tab: "botling.whiteboard/botling.whiteboard" } } });
});

it("with the plugin off there is no Whiteboard button (the core has no whiteboard of its own); a project bot has none either", async () => {
  const off = await render(MAIN, { plugins: { ...plugins, mainTabs: [] } }, true);
  expect(off.buttons()).toEqual(["Chat", "Storage"]);
  expect(off.host.querySelector(".chat-column")?.className).not.toContain("whiteboard-on");
  const project = await render(PROJECT, { plugins: board }, true);
  expect(project.buttons()).toEqual(["Chat", "Storage"]);
});

it("there is no Board button, with botling.board on, off or not known yet; the Storage tab is always there", async () => {
  const off = await render(MAIN, { plugins: { ...plugins, plugins: [boardPlugin(false)] } });
  expect(off.buttons()).toEqual(["Chat", "Storage"]);
  const unknown = await render(MAIN, { plugins: null });
  expect(unknown.buttons()).toEqual(["Chat", "Storage"]);
});

it("the Storage tab is kept for the bot like a plugin tab, and its list takes the chat's place", async () => {
  const { host, requests, update } = await render(MAIN);
  const storage = host.querySelector<HTMLButtonElement>(".main-tab-switch.storage-switch")!;
  await act(async () => storage.click());
  expect(requests).toContainEqual({ type: "settings.set", change: { key: "mainTab", value: { botId: MAIN, tab: "botling/storage" } } });
  await update({ settings: { ...settingsView({}), mainTabs: { [MAIN]: "botling/storage" } } });
  expect(storage.getAttribute("aria-pressed")).toBe("true");
  expect(host.querySelector(".chat-column")?.classList.contains("main-tab-on")).toBe(true);
  expect(host.querySelector(".storage-main .storage-tab")).not.toBeNull();
  expect(host.querySelector(".main-tab[data-plugin]")).toBeNull();
  expect(requests).toContainEqual({ type: "storage.list", botId: MAIN });
});

// Dynamic tabs: a tab is in the header while it is in use (on screen), pinned for the bot, or marked for it by its plugin.
const coachTab = { plugin: "coach", id: "coach.page", title: "Reading", forRole: "marked" as const, bots: [PROJECT] };
const noteTab = { plugin: "botling.note", id: "botling.note.tab", title: "Note", forRole: "any" as const };
const dynamic: PluginsView = { ...plugins, mainTabs: [noteTab, plugins.mainTabs![1]!, coachTab] };
const GIT = "git/git.log";
const catalog = ["chat", "botling.note/botling.note.tab", GIT, "coach/coach.page", "botling/storage"];
const visibility = (shown: boolean) => ({ key: "tabLayout", value: { botId: PROJECT, catalog, visibility: { tab: GIT, shown } } });
const pinned = (botId: string, tabs: string[]) => ({ settings: settingsView({ pinnedTabs: { [botId]: tabs } }) });

it("the switcher opens an unpinned tab from its name, and plugin-marked tabs appear on the bar", async () => {
  const { host, buttons, requests } = await render(PROJECT, { plugins: dynamic });
  expect(buttons()).toEqual(["Chat", "Note", "Reading", "Storage"]);
  const more = host.querySelector<HTMLButtonElement>(".tab-arrange-trigger")!;
  expect(more.textContent).toBe("1");
  await act(async () => more.click());
  expect([...host.querySelectorAll<HTMLElement>('[data-tab-group="other"] [data-arrange-key]')].map((row) => row.dataset.arrangeKey)).toEqual([GIT]);
  await act(async () => host.querySelector<HTMLButtonElement>(`[data-arrange-key="${GIT}"] .tab-arrange-name`)!.click());
  expect(requests).toContainEqual({ type: "settings.set", change: { key: "mainTab", value: { botId: PROJECT, tab: GIT } } });
  expect(buttons()).toEqual(["Chat", "Note", "Reading", "Storage", "Git"]);
  expect(host.querySelector(".tab-track [aria-pressed=true]")?.textContent).toBe("Git");
  expect(host.querySelector(".main-tab")?.getAttribute("data-plugin")).toBe("git");
  expect(host.querySelector(".tab-arrange-panel")).toBeNull();
});

it("right click opens a menu, can move a tab, and hides it only after the hide action", async () => {
  const { host, requests, update } = await render(PROJECT, { plugins: dynamic, ...pinned(PROJECT, [GIT]) });
  const git = host.querySelector<HTMLButtonElement>(`.main-tab-switch[data-tab="${GIT}"]`)!;
  const context = () => git.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  await act(async () => { expect(context()).toBe(false); });
  expect(requests.filter((request) => request.change?.key === "tabLayout")).toEqual([]);
  await act(async () => {
    [...host.querySelectorAll<HTMLButtonElement>(".tab-context-menu button")].find((button) => button.textContent === "Move left")!.click();
  });
  expect(requests.at(-1)).toMatchObject({ change: { value: { order: ["chat", GIT, catalog[1], catalog[3], catalog[4]] } } });
  await act(async () => { context(); });
  await act(async () => {
    [...host.querySelectorAll<HTMLButtonElement>(".tab-context-menu button")].find((button) => button.textContent === "Hide Git")!.click();
  });
  expect(requests).toContainEqual({ type: "settings.set", change: visibility(false) });
  await update({ settings: settingsView(applySetting({}, { key: "tabLayout", value: { botId: PROJECT, catalog, visibility: { tab: GIT, shown: false } } })) });
  expect(host.querySelector(`.main-tab-switch[data-tab="${GIT}"]`)).toBeNull();
});

it("the arrange panel lists hidden tabs, renames on click and toggles visibility while guarding Chat", async () => {
  const { host, requests } = await render(PROJECT, { plugins: dynamic });
  await act(async () => host.querySelector<HTMLButtonElement>(".tab-arrange-trigger")!.click());
  const rows = [...host.querySelectorAll<HTMLElement>(".tab-arrange-row")];
  expect(rows.map((row) => row.dataset.arrangeKey)).toEqual([GIT, "chat", catalog[1], catalog[3], catalog[4]]);
  expect(rows.find((row) => row.dataset.arrangeKey === "chat")!.querySelector<HTMLButtonElement>(".tab-arrange-pin")?.disabled).toBe(true);
  const git = rows.find((row) => row.dataset.arrangeKey === GIT)!;
  const toggle = git.querySelector<HTMLButtonElement>(".tab-arrange-pin")!;
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  await act(async () => toggle.click());
  expect(requests).toContainEqual({ type: "settings.set", change: visibility(true) });
  await act(async () => git.querySelector<HTMLButtonElement>(".tab-arrange-rename")!.click());
  const input = git.querySelector<HTMLInputElement>("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Changes");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(requests.at(-1)).toMatchObject({ change: { key: "tabLayout", value: { label: { tab: GIT, text: "Changes" } } } });
  await act(async () => git.querySelector<HTMLButtonElement>(".tab-arrange-home")!.click());
  expect(requests.at(-1)).toMatchObject({ change: { value: { defaultTab: GIT } } });
});

it("a default wins over the remembered tab on bot entry, but a pick can leave it until the next visit", async () => {
  const settings = settingsView(applySetting({ mainTabs: { [PROJECT]: "botling/storage" } },
    { key: "tabLayout", value: { botId: PROJECT, catalog, defaultTab: GIT } }));
  const { host, update } = await render(PROJECT, { plugins: dynamic, settings });
  const activeKey = () => host.querySelector(".main-tab")?.getAttribute("data-plugin") === "git"
    ? GIT : host.querySelector<HTMLElement>(".tab-track [aria-pressed=true]")?.dataset.arrangeKey;
  expect(activeKey()).toBe(GIT);
  await act(async () => host.querySelector<HTMLButtonElement>('.tab-track [data-arrange-key="chat"]')!.click());
  expect(activeKey()).toBe("chat");
  await update({ chat: { botId: MAIN, messages: [], running: null, live: [] } });
  await update({ chat: { botId: PROJECT, messages: [], running: null, live: [] } });
  expect(activeKey()).toBe(GIT);
});

it("a pin belongs to one bot: another bot's pin does not show here", async () => {
  const { buttons } = await render(PROJECT, { plugins: dynamic, ...pinned(MAIN, [GIT]) });
  expect(buttons()).toEqual(["Chat", "Note", "Reading", "Storage"]);
});

const key = (key: string, extras: KeyboardEventInit = {}) => new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extras });

it("⌘K opens the same switcher with recent tabs, and ⌘2 picks the second visible tab", async () => {
  const { host, requests } = await render(PROJECT, { plugins: dynamic });
  await act(async () => host.querySelector<HTMLButtonElement>(".storage-switch")!.click());
  await act(async () => window.dispatchEvent(key("k", { metaKey: true })));
  const panel = host.querySelector(".tab-arrange-panel")!;
  const search = panel.querySelector("input")!;
  expect(document.activeElement).toBe(search);
  expect(panel.querySelector(".tab-arrange-recents")?.textContent).toContain("Chat");
  await act(async () => search.dispatchEvent(key("Escape")));
  expect(host.querySelector(".tab-arrange-panel")).toBeNull();
  await act(async () => window.dispatchEvent(key("2", { metaKey: true })));
  expect(requests).toContainEqual({ type: "settings.set", change: { key: "mainTab", value: { botId: PROJECT, tab: catalog[1] } } });
});

it("switcher search accepts a plugin id; arrows and Enter open the selected result", async () => {
  const { host, requests } = await render(PROJECT, { plugins: dynamic });
  await act(async () => host.querySelector<HTMLButtonElement>(".tab-arrange-trigger")!.click());
  const search = host.querySelector<HTMLInputElement>(".tab-arrange-search input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "coach");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(host.querySelectorAll(".tab-arrange-row")).toHaveLength(1);
  await act(async () => search.dispatchEvent(key("ArrowDown")));
  await act(async () => search.dispatchEvent(key("Enter")));
  expect(requests).toContainEqual({ type: "settings.set", change: { key: "mainTab", value: { botId: PROJECT, tab: catalog[3] } } });
});

it("closes the switcher when the bot changes", async () => {
  const { host, update } = await render(PROJECT, { plugins: dynamic });
  await act(async () => host.querySelector<HTMLButtonElement>(".tab-arrange-trigger")!.click());
  expect(host.querySelector(".tab-arrange-panel")).not.toBeNull();
  await update({ chat: { botId: MAIN, messages: [], running: null, live: [] } });
  expect(host.querySelector(".tab-arrange-panel")).toBeNull();
});

it("dragging a grip across sections pins the tab and saves the drop order", async () => {
  const { host, requests } = await render(PROJECT, { plugins: dynamic });
  await act(async () => host.querySelector<HTMLButtonElement>(".tab-arrange-trigger")!.click());
  const other = host.querySelector<HTMLElement>('[data-tab-group="other"]')!;
  const pinned = host.querySelector<HTMLElement>('[data-tab-group="pinned"]')!;
  vi.spyOn(other, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 220, 90));
  vi.spyOn(pinned, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 90, 220, 90));
  const grip = other.querySelector(`[data-arrange-key="${GIT}"] .tab-arrange-grip`)!;
  const point = (kind: string, y: number) => new MouseEvent(kind, { button: 0, clientY: y, bubbles: true, cancelable: true });
  await act(async () => grip.dispatchEvent(point("pointerdown", 20)));
  await act(async () => window.dispatchEvent(point("pointermove", 115)));
  expect(host.querySelector(`[data-tab-group="pinned"] [data-arrange-key="${GIT}"]`)).not.toBeNull();
  await act(async () => window.dispatchEvent(point("pointerup", 115)));
  expect(requests).toContainEqual(expect.objectContaining({
    change: { key: "tabLayout", value: { botId: PROJECT, catalog, visibility: { tab: GIT, shown: true }, order: expect.any(Array) } },
  }));
});

it("ignores IME and already handled shortcut events", async () => {
  const { host } = await render(PROJECT, { plugins: dynamic });
  await act(async () => window.dispatchEvent(key("k", { metaKey: true, isComposing: true })));
  expect(host.querySelector(".tab-arrange-panel")).toBeNull();
  const handled = key("k", { metaKey: true });
  handled.preventDefault();
  await act(async () => window.dispatchEvent(handled));
  expect(host.querySelector(".tab-arrange-panel")).toBeNull();
});

it("falls back to sidebar search when the tab bar is hidden", async () => {
  const { host } = await render(PROJECT, { plugins: dynamic });
  host.querySelector(".shell")!.classList.add("browser-mini");
  await act(async () => window.dispatchEvent(key("k", { metaKey: true })));
  expect(host.querySelector(".tab-arrange-panel")).toBeNull();
  await vi.waitFor(() => expect(document.activeElement).toBe(host.querySelector('[aria-label="Search bots"]')));
});

it("Esc rolls back a panel drag and the subsequent pointer release cannot save it", async () => {
  const { host, requests } = await render(PROJECT, { plugins: dynamic });
  await act(async () => host.querySelector<HTMLButtonElement>(".tab-arrange-trigger")!.click());
  const other = host.querySelector<HTMLElement>('[data-tab-group="other"]')!;
  const pinned = host.querySelector<HTMLElement>('[data-tab-group="pinned"]')!;
  vi.spyOn(other, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 220, 90));
  vi.spyOn(pinned, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 90, 220, 90));
  const grip = other.querySelector(`[data-arrange-key="${GIT}"] .tab-arrange-grip`)!;
  const point = (kind: string, y: number) => new MouseEvent(kind, { button: 0, clientY: y, bubbles: true, cancelable: true });
  await act(async () => grip.dispatchEvent(point("pointerdown", 20)));
  await act(async () => window.dispatchEvent(point("pointermove", 115)));
  expect(host.querySelector(`[data-tab-group="pinned"] [data-arrange-key="${GIT}"]`)).not.toBeNull();
  await act(async () => host.querySelector(".tab-arrange-search input")!.dispatchEvent(key("Escape")));
  await act(async () => window.dispatchEvent(point("pointerup", 115)));
  expect(requests.filter((request) => request.change?.key === "tabLayout")).toEqual([]);
});

it("can rename a plug-in with a long title through a separate action", async () => {
  const views = { ...plugins, mainTabs: [{ ...plugins.mainTabs![1]!, title: "A".repeat(80) }] };
  const { host, requests } = await render(PROJECT, { plugins: views });
  await act(async () => host.querySelector<HTMLButtonElement>(".tab-arrange-trigger")!.click());
  await act(async () => host.querySelector<HTMLButtonElement>(".tab-arrange-rename")!.click());
  const input = host.querySelector<HTMLInputElement>(".tab-rename")!;
  expect(input.value.length).toBe(40);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Changes");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => input.dispatchEvent(key("Enter")));
  expect(requests.at(-1)?.change?.value?.label).toEqual({ tab: GIT, text: "Changes" });
});
