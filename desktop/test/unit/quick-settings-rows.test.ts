// @vitest-environment jsdom
// The ☀ quick settings popover's rows (compact chrome, part A): Chat style, Appearance and Title bar are value+▾ rows that send
// `settings.set`; "More switches…" opens the rest. jsdom only: no window, no focus taken.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QuickRow, SidebarSettings } from "../../src/renderer/SidebarSettings";
import { settingsView } from "../../src/core/settings";
import type { Client } from "../../src/renderer/client";

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

function choose(select: HTMLSelectElement, value: string) {
  return act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("QuickRow", () => {
  it("shows its current value next to the ▾ and reports a new choice", async () => {
    const onChange = vi.fn();
    await act(async () => root.render(createElement(QuickRow, { label: "Appearance", value: "light", options: [{ value: "dark", label: "Dark" }, { value: "light", label: "Light" }], onChange })));
    expect(host.querySelector(".qs-label")?.textContent).toBe("Appearance");
    expect(host.querySelector(".qs-current")?.textContent).toBe("Light");
    await choose(host.querySelector("select")!, "dark");
    expect(onChange).toHaveBeenCalledWith("dark");
  });

  it("an option with an icon shows the icon (its name is the tooltip) instead of its words; the menu still lists the words (UI-01)", async () => {
    const onChange = vi.fn();
    await act(async () => root.render(createElement(QuickRow, { label: "Chat style", value: "board", options: [{ value: "bubble", label: "Bubble", icon: "bubble" }, { value: "board", label: "Board", icon: "grid" }], onChange })));
    const current = host.querySelector<HTMLElement>(".qs-current")!;
    expect(current.querySelector("svg")).not.toBeNull();
    expect(current.textContent).toBe("");
    // The tooltip is on the select: it lies over the whole value (opacity 0), so a title on the icon under it would never be hovered.
    expect(host.querySelector("select")!.title).toBe("Board");
    expect(current.hasAttribute("title")).toBe(false);
    expect([...host.querySelectorAll("option")].map((option) => option.textContent)).toEqual(["Bubble", "Board"]);
    await choose(host.querySelector("select")!, "bubble");
    expect(onChange).toHaveBeenCalledWith("bubble");
  });

  it("a row without icons has no tooltip on its select (its words are shown)", async () => {
    await act(async () => root.render(createElement(QuickRow, { label: "Appearance", value: "light", options: [{ value: "dark", label: "Dark" }, { value: "light", label: "Light" }], onChange: vi.fn() })));
    expect(host.querySelector("select")!.hasAttribute("title")).toBe(false);
  });
});

describe("the quick settings popover", () => {
  async function open(settings = settingsView({})) {
    const request = vi.fn(async (command: { type: string; change?: { key: string; value: unknown } }) => command.type === "settings.set" ? { ...settings, [command.change!.key]: command.change!.value } : { plugins: [] });
    const client = { request, onEvent: () => () => {} } as unknown as Client;
    await act(async () => root.render(createElement(SidebarSettings, { client, settings, plugins: null, settingsOpen: false, onOpen: vi.fn() })));
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Quick settings"]')!.click());
    return request;
  }

  it("with no plugin block, has Chat style, Appearance and Title bar rows with their defaults (Chat style shows an icon, its name the tooltip), and the link to all settings", async () => {
    await open();
    const rows = [...host.querySelectorAll(".qs-row")].map((row) => [row.querySelector(".qs-label")?.textContent, row.querySelector<HTMLElement>("select")?.title || row.querySelector(".qs-current")?.textContent]);
    expect(rows).toEqual([["Chat style", "Bubble"], ["Appearance", "Dark"], ["Title bar", "Auto-hide"]]);
    expect(host.querySelector(".qs-row .qs-current svg")).not.toBeNull();
    expect([...host.querySelectorAll('select[aria-label="Chat style"] option')].map((option) => option.getAttribute("value"))).toEqual(["bubble", "board"]);
    expect(host.querySelector(".all-settings")?.textContent).toContain("All settings");
    expect(host.querySelector(".qs-more")).toBeNull();
  });

  it("shows the saved chat style: Board when settings.json holds \"board\" (its icon, the select on it)", async () => {
    await open(settingsView({ chatStyle: "board" }));
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Chat style"]')!;
    expect(select.value).toBe("board");
    expect(select.title).toBe("Board");
  });

  it("disables its rows while a change is being saved, so a second choice is not sent meanwhile", async () => {
    const settings = settingsView({});
    let finish: (value: unknown) => void = () => {};
    const request = vi.fn((command: { type: string }) => command.type === "settings.set" ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve({ plugins: [] }));
    const client = { request, onEvent: () => () => {} } as unknown as Client;
    await act(async () => root.render(createElement(SidebarSettings, { client, settings, plugins: null, settingsOpen: false, onOpen: vi.fn() })));
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Quick settings"]')!.click());
    await choose(host.querySelector<HTMLSelectElement>('select[aria-label="Title bar"]')!, "always");
    for (const label of ["Chat style", "Appearance", "Title bar"]) expect(host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!.disabled).toBe(true);
    await act(async () => { finish({ ...settings, titleBar: "always" }); });
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="Chat style"]')!.disabled).toBe(false);
  });

  it("puts the keyboard focus on the first row's menu when it opens", async () => {
    await open();
    expect(document.activeElement).toBe(host.querySelector('select[aria-label="Chat style"]'));
  });

  it("sends each choice as settings.set: chatStyle, appTheme, titleBar", async () => {
    const request = await open();
    const selects = [...host.querySelectorAll<HTMLSelectElement>(".qs-row select")];
    await choose(selects[0]!, "board");
    expect(request).toHaveBeenLastCalledWith({ type: "settings.set", change: { key: "chatStyle", value: "board" } });
    await choose(selects[1]!, "light");
    expect(request).toHaveBeenLastCalledWith({ type: "settings.set", change: { key: "appTheme", value: "light" } });
    await choose(selects[2]!, "always");
    expect(request).toHaveBeenLastCalledWith({ type: "settings.set", change: { key: "titleBar", value: "always" } });
  });

  it("opens the rest under 'More switches…' and folds it again when the popover closes", async () => {
    await open();
    const toggle = host.querySelector<HTMLButtonElement>(".qs-more-toggle")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await act(async () => toggle.click());
    expect(host.querySelector(".qs-more")).not.toBeNull();
    expect(host.querySelector('[role="switch"]')).not.toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Quick settings"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Quick settings"]')!.click());
    expect(host.querySelector(".qs-more")).toBeNull();
  });
});
