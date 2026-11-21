// @vitest-environment jsdom
// The left column of the compact chrome (part A): a row is dense (about 26px) until something is going on (about 32px), and the bottom
// is one row whose "New ▾" menu holds Add project and New bot. jsdom only: no window, no focus taken.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rowBusy } from "../../src/renderer/rail-parts";
import { NewMenu } from "../../src/renderer/SidebarRail";
import { chromeWords } from "../../src/renderer/chrome-text";

const quiet = { unread: 0, needsYou: 0, waiting: false, working: false, workers: 0 };

describe("rowBusy", () => {
  it("is false for a row with nothing going on", () => {
    expect(rowBusy(quiet)).toBe(false);
  });
  it("is true for each thing that goes on: unread, waiting on you (count or flag), working, workers", () => {
    for (const over of [{ unread: 1 }, { needsYou: 2 }, { waiting: true }, { working: true }, { workers: 3 }]) expect(rowBusy({ ...quiet, ...over })).toBe(true);
  });
});

describe("the New menu", () => {
  let host: HTMLDivElement;
  let root: Root;
  const words = chromeWords("en");
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });

  it("is one button, and its menu holds Add project and New bot", async () => {
    const onAddProject = vi.fn(), onNewBot = vi.fn();
    await act(async () => root.render(createElement(NewMenu, { words, making: false, onAddProject, onNewBot })));
    const button = host.querySelector<HTMLButtonElement>(".rail-new-button")!;
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[role="menu"]')).toBeNull();
    await act(async () => button.click());
    expect(button.getAttribute("aria-expanded")).toBe("true");
    const items = [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    expect(items.map((item) => item.textContent)).toEqual(["Add project", "New bot"]);
    await act(async () => items[0]!.click());
    expect(onAddProject).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[role="menu"]')).toBeNull();
    await act(async () => button.click());
    await act(async () => host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')[1]!.click());
    expect(onNewBot).toHaveBeenCalledTimes(1);
  });

  it("closes on Escape and on a click outside", async () => {
    await act(async () => root.render(createElement(NewMenu, { words, making: false, onAddProject() {}, onNewBot() {} })));
    await act(async () => host.querySelector<HTMLButtonElement>(".rail-new-button")!.click());
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })));
    expect(host.querySelector('[role="menu"]')).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>(".rail-new-button")!.click());
    await act(async () => document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    expect(host.querySelector('[role="menu"]')).toBeNull();
  });
});
