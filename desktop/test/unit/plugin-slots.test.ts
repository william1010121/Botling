// @vitest-environment jsdom
// The two places a plugin's view can sit inside the app page's own surfaces: a page of Settings (`settings.section`) and a
// block in the sidebar gear's popover (`quickSettings`). Each is the plugin's sandboxed frame, sized to its content
// (the frame's `resize`); without such a plugin neither shows anything, and the popover is placed as before.
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PluginsView } from "../../src/contract";
import { settingsView } from "../../src/core/settings";
import type { Client } from "../../src/renderer/client";
import { SettingsSheet } from "../../src/renderer/Settings";
import { SidebarSettings } from "../../src/renderer/SidebarSettings";
import { FRAME_ESCAPE } from "../../src/renderer/TicketReport";
import { panelPage } from "../../src/renderer/panel-page";
import { loadSettingsShell, type SettingsShell } from "../settings-shell";

const plugins: PluginsView = {
  plugins: [], broken: [], host: { running: true, problem: null }, secretsProblem: null,
  settingsSections: [{ plugin: "meter", id: "meter.page", title: "Meter", terms: "quota rings", after: "engines", link: "Meter by bot" }],
  // The usage block is what folds the rows away; meter is another plugin's block beside it.
  quickSettings: [{ plugin: "botling.usage", id: "botling.usage.quota", title: "Subscription usage" }, { plugin: "meter", id: "meter.rings", title: "Rings" }],
};
// Settings and the gear draw from the settings plugin's slots (M7-02d): each test loads the plugin and, when it wants plugin pages
// and blocks, hands the plugin list to the feed as the shell does. The `plugins` prop alone shows no plugin's page.
let host: HTMLDivElement, root: Root, shell: SettingsShell | null = null;
const withShell = async (view: PluginsView | null = null) => { shell = await loadSettingsShell(view); };
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); await shell?.stop(); shell = null; host.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks(); (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false; });

function client() {
  const requests: any[] = [];
  const request = vi.fn(async (command: any) => {
    requests.push(command);
    if (command.type === "plugins.panel") return { title: "t", source: "export const activate = () => {};", settings: {} };
    if (command.type === "card.page") return { url: `botling-card://page/${requests.length}` };
    if (command.type === "plugins.list") return { plugins: [] }; // Plugins.tsx reads list.plugins for the frame's stamp
    return settingsView({});
  });
  return { requests, client: { request, onEvent: () => () => {} } as unknown as Client };
}
const frameOf = () => host.querySelector<HTMLIFrameElement>("iframe.plugin-slot-frame");
const resizeTo = async (height: number) => {
  const frame = frameOf()!;
  await act(async () => { window.dispatchEvent(new MessageEvent("message", { data: { ccb: "resize", height }, origin: "null", source: frame.contentWindow })); });
};

it("Settings: a plugin's page sits under Plugins (indented), is found by its terms, and its frame is sized to its content", async () => {
  await withShell(plugins);
  const { client: c, requests } = client();
  await act(async () => root.render(createElement(SettingsSheet, { client: c, settings: settingsView({}), bot: null, plugins, onClose() {} })));
  const tabs = () => [...host.querySelectorAll(".settings-tab")].map((tab) => tab.textContent?.replace("New", ""));
  // Grouped pages: a plugin's own page goes under Plugins, whatever core page it names (`after`).
  expect(tabs().slice(7, 11)).toEqual(["Engine setup", "Plugins", "Meter", "Updates"]);
  expect([...host.querySelectorAll(".settings-tab")].find((tab) => tab.textContent === "Meter")!.className).toContain("indent");
  expect([...host.querySelectorAll(".settings-nav-title")].map((title) => title.textContent)).toEqual(["App", "Bots", "Connect", "Advanced"]);
  expect(tabs()).not.toContain("Usage");
  const search = host.querySelector<HTMLInputElement>(".settings-search")!;
  const type = async (value: string) => act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, value); search.dispatchEvent(new Event("input", { bubbles: true })); });
  await type("rings");
  expect(tabs()).toEqual(["Meter"]);
  expect(host.querySelector(".settings-header h2")?.textContent).toBe("Meter");
  await vi.waitFor(() => expect(frameOf()).not.toBeNull());
  expect(requests).toContainEqual({ type: "plugins.panel", name: "meter", panel: "meter.page" });
  expect(frameOf()!.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frameOf()!.style.height).toBe("0px");
  await resizeTo(321);
  expect(frameOf()!.style.height).toBe("321px");
});

it("Settings: without a plugin page the core pages are the same, and Usage is not one of them", async () => {
  await withShell();
  const { client: c } = client();
  await act(async () => root.render(createElement(SettingsSheet, { client: c, settings: settingsView({}), bot: null, plugins: null, onClose() {} })));
  expect([...host.querySelectorAll(".settings-tab")].map((tab) => tab.textContent?.replace("New", ""))).toEqual(
    ["General", "Appearance", "Shortcuts", "Models & workers", "Permissions", "Chat & reports", "Skills", "Engine setup", "Plugins", "Updates", "Developer"]);
  expect(frameOf()).toBeNull();
});

it("the gear popover draws each quickSettings block above the switch, links to the plugin's page, and opens it by its qualified id", async () => {
  await withShell(plugins);
  const { client: c, requests } = client();
  const onOpen = vi.fn();
  await act(async () => root.render(createElement(SidebarSettings, { client: c, settings: settingsView({}), plugins, settingsOpen: false, onOpen })));
  expect(frameOf()).toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Quick settings"]')!.click());
  // The blocks open the popover; the rows, the switch and the links wait for "More switches…".
  expect(host.querySelector(".qs-blocks .plugin-slot")).not.toBeNull();
  expect(host.querySelector(".qs-row")).toBeNull();
  expect(host.querySelector('[role="switch"]')).toBeNull();
  expect(document.activeElement).toBe(host.querySelector(".qs-more-toggle"));
  await vi.waitFor(() => expect(requests).toContainEqual({ type: "plugins.panel", name: "meter", panel: "meter.rings" }));
  await vi.waitFor(() => expect(frameOf()).not.toBeNull());
  await act(async () => host.querySelector<HTMLButtonElement>(".qs-more-toggle")!.click());
  const order = [...host.querySelector(".sidebar-settings-popover")!.children].map((child) => child.className);
  expect(order).toEqual(["qs-blocks", "qs-row", "qs-row", "qs-row", "qs-more", "qs-foot"]);
  const popover = host.querySelector(".sidebar-settings-popover .qs-more")!;
  const link = [...popover.querySelectorAll("button")].find((button) => button.textContent?.startsWith("Meter by bot"))!;
  const labels = [...popover.querySelectorAll(".sidebar-settings-links button")].map((button) => button.textContent);
  expect(labels.indexOf(link.textContent)).toBe(1); // after Plugins, before Developer settings
  await act(async () => link.click());
  expect(onOpen).toHaveBeenLastCalledWith("meter/meter.page");
});

it("the gear popover keeps a failed change in view when the rows are folded away, and stays open for a press inside a block's frame", async () => {
  await withShell(plugins);
  const { client: c } = client();
  const failing = { ...c, request: (cmd: any) => cmd.type === "settings.set" ? Promise.reject(new Error("Settings could not be saved")) : c.request(cmd) } as typeof c;
  await act(async () => root.render(createElement(SidebarSettings, { client: failing, settings: settingsView({}), plugins, settingsOpen: false, onOpen() {} })));
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Quick settings"]')!.click());
  const toggle = () => act(async () => host.querySelector<HTMLButtonElement>(".qs-more-toggle")!.click());
  await toggle();
  await act(async () => host.querySelector<HTMLInputElement>('[role="switch"]')!.click());
  await toggle();
  expect(host.querySelector(".qs-row")).toBeNull();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("Settings could not be saved");
  await vi.waitFor(() => expect(frameOf()).not.toBeNull());
  const focused = vi.spyOn(document, "activeElement", "get");
  focused.mockReturnValue(frameOf());
  await act(async () => { window.dispatchEvent(new Event("blur")); });
  expect(host.querySelector('[role="dialog"]')).not.toBeNull();
  focused.mockReturnValue(document.createElement("iframe")); // the chat page's frame
  await act(async () => { window.dispatchEvent(new Event("blur")); });
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  focused.mockRestore();
});

it("the gear popover closes on Escape heard inside a block's frame, and when focus goes on from that frame to another one", async () => {
  await withShell(plugins);
  const { client: c } = client();
  await act(async () => root.render(createElement(SidebarSettings, { client: c, settings: settingsView({}), plugins, settingsOpen: false, onOpen() {} })));
  const sun = host.querySelector<HTMLButtonElement>('[aria-label="Quick settings"]')!;
  await act(async () => sun.click());
  await act(async () => { window.dispatchEvent(new Event(FRAME_ESCAPE)); });
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(sun);
  await act(async () => sun.click());
  await vi.waitFor(() => expect(frameOf()).not.toBeNull());
  const focused = vi.spyOn(document, "activeElement", "get");
  focused.mockReturnValue(frameOf());
  await act(async () => { window.dispatchEvent(new Event("blur")); });
  focused.mockReturnValue(document.createElement("iframe")); // no event says so
  await vi.waitFor(async () => { await act(async () => {}); expect(host.querySelector('[role="dialog"]')).toBeNull(); });
  focused.mockRestore();
});

it("the gear popover shows the rows at once beside another plugin's block when there is no usage block", async () => {
  const others = { ...plugins, quickSettings: plugins.quickSettings!.filter((block) => block.plugin !== "botling.usage") } as typeof plugins;
  expect(others.quickSettings!.length).toBeGreaterThan(0);
  await withShell(others);
  const { client: c } = client();
  await act(async () => root.render(createElement(SidebarSettings, { client: c, settings: settingsView({}), plugins: others, settingsOpen: false, onOpen() {} })));
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Quick settings"]')!.click());
  expect(host.querySelector(".qs-blocks .plugin-slot")).not.toBeNull();
  expect(host.querySelectorAll(".qs-row")).toHaveLength(3);
});

it("the gear popover stops holding the rings' height once their frame says it failed", async () => {
  await withShell(plugins);
  const { client: c } = client();
  await act(async () => root.render(createElement(SidebarSettings, { client: c, settings: settingsView({}), plugins, settingsOpen: false, onOpen() {} })));
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Quick settings"]')!.click());
  await vi.waitFor(() => expect(frameOf()).not.toBeNull());
  // The frame is heard once its listener is registered, just after it appears: said again until the slot shows it.
  await vi.waitFor(async () => {
    await act(async () => { window.dispatchEvent(new MessageEvent("message", { data: { ccb: "error", message: "boom" }, origin: "null", source: frameOf()!.contentWindow })); });
    expect(host.querySelector('[data-plugin="botling.usage"] > .plugins-result')?.textContent).toBe("The panel failed: boom");
  });
  const css = readFileSync("src/renderer/styles/07-compact-chrome.css", "utf8");
  expect(css).toContain('[data-plugin="botling.usage"]:has(> :is(.plugins-problem, .plugins-result)) { min-height: 0; }');
});

it("the gear popover without plugin blocks has no frame and no extra link", async () => {
  await withShell();
  const { client: c } = client();
  await act(async () => root.render(createElement(SidebarSettings, { client: c, settings: settingsView({}), plugins: null, settingsOpen: false, onOpen() {} })));
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Quick settings"]')!.click());
  // With no block to show, the rows are there from the start: the popover is never nearly empty.
  expect(host.querySelectorAll(".qs-row")).toHaveLength(3);
  expect(host.querySelector(".qs-blocks")).toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>(".qs-more-toggle")!.click());
  expect(frameOf()).toBeNull();
  expect([...host.querySelectorAll(".sidebar-settings-links button")].map((button) => button.textContent)).toHaveLength(2); // Plugins, Developer settings (All settings is the foot's link)
});

it("repositions the popup when a block's height changes after it was placed", async () => {
  let resize!: () => void;
  const disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe() {} disconnect = disconnect;
  });
  let height = 300;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return { top: this.classList.contains("strip-gear") ? 700 : 0, left: 24, right: 48,
      width: 300, height: this.classList.contains("sidebar-settings-popover") ? height : 24 } as DOMRect;
  });
  const { client: c } = client();
  await act(async () => root.render(createElement(SidebarSettings, { client: c, settings: null, plugins: null, settingsOpen: false, onOpen() {} })));
  const toggle = async () => act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Quick settings"]')!.click());
  await toggle();
  const popup = () => host.querySelector<HTMLElement>(".sidebar-settings-popover")!;
  expect(popup().style.top).toBe("392px");
  height = 500;
  await act(async () => resize());
  expect(popup().style.top).toBe("192px");
  await toggle();
  expect(disconnect).toHaveBeenCalledOnce();
});

it("a fit page sizes to its content and tells the page; an ordinary panel page does not", () => {
  const fit = panelPage("meter", "meter.rings", "export const activate = () => {}", {}, { fontSize: 14 });
  expect(fit).toContain('const FIT = true');
  expect(fit).toContain('post({ ccb: "resize", height })');
  expect(fit).toContain("background: transparent");
  expect(fit).toContain("14px/1.5");
  const panel = panelPage("meter", "meter.rings", "export const activate = () => {}", {});
  expect(panel).toContain("const FIT = false");
  expect(panel).toContain("#panel-root { padding: 12px;");
});

it("a page is told which bot it is about (ccb.context), and has none otherwise", () => {
  const page = panelPage("botling.git", "botling.git.worktrees", "export const activate = () => {}", {}, { fontSize: 13 }, { botId: "B1" });
  expect(page).toContain('const CONTEXT = Object.freeze({"botId":"B1"});');
  expect(page).toContain("context: CONTEXT,");
  expect(panelPage("meter", "meter.rings", "export const activate = () => {}", {})).toContain("const CONTEXT = Object.freeze({});");
});
