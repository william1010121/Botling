// @vitest-environment jsdom
// The title bar of the compact chrome (part A): a thin strip that is always there, the full bar that fades in on the top edge and stays
// while a popover opened from it is open. The rules are in title-bar.ts; TopBar.tsx draws them. jsdom only: no window, no focus taken.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { desktop } from "../helpers";
import { attentionChips, createHoverGate, engineDots, fullBarShown, headerIcon, HIDE_DELAY_MS, popoverHeld, titleBarMode } from "../../src/renderer/title-bar";
import { AttentionChips, TopBar } from "../../src/renderer/TopBar";
import { shellOverlayActive, shellOverlayHoverOnly, shellOverlayRevealImmediately } from "../../src/renderer/ShellOverlay";
import type { BotView, SubagentRowView } from "../../src/contract";

const base: BotView = { id: "a", name: "botling", role: "manager", avatar: "square", folder: "/w", phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };
const now = Date.now();
const worker = (id: string, status: SubagentRowView["status"], ago = 60_000): SubagentRowView => ({ id, title: id, status, prompt: id, head: "claude", startedAt: now - ago, ...(status === "running" ? {} : { endedAt: now - ago + 1000 }), steps: [] } as unknown as SubagentRowView);

describe("when the full bar is shown", () => {
  it("is always in 'always' mode, and in 'auto' only with the pointer, a held popover or keyboard focus", () => {
    expect(fullBarShown({ mode: "always", hover: false, held: false })).toBe(true);
    expect(fullBarShown({ mode: "auto", hover: false, held: false })).toBe(false);
    expect(fullBarShown({ mode: "auto", hover: true, held: false })).toBe(true);
    expect(fullBarShown({ mode: "auto", hover: false, held: true })).toBe(true);
    expect(fullBarShown({ mode: "auto", hover: false, held: false, focusWithin: true })).toBe(true);
  });
  it("reads any setting value but 'always' as auto-hide", () => {
    expect(titleBarMode("always")).toBe("always");
    for (const value of ["auto", undefined, null, "hidden", 1]) expect(titleBarMode(value)).toBe("auto");
  });
  it("holds for an open popover: a trigger inside says aria-expanded=true", () => {
    const root = document.createElement("div");
    root.innerHTML = '<button aria-expanded="false"></button>';
    expect(popoverHeld(root)).toBe(false);
    root.querySelector("button")!.setAttribute("aria-expanded", "true");
    expect(popoverHeld(root)).toBe(true);
    expect(popoverHeld(null)).toBe(false);
  });
  it("is not held by an open bottom panel's toggle (the Terminal docked under the chat is not a popover of the bar)", () => {
    const root = document.createElement("div");
    root.innerHTML = '<button class="bottom-toggle" aria-expanded="true"></button>';
    expect(popoverHeld(root)).toBe(false);
    root.insertAdjacentHTML("beforeend", '<button class="header-button" aria-expanded="true"></button>');
    expect(popoverHeld(root)).toBe(true);
  });
  it("lets the bar's controls opt out of the 'Always shown' drag area (a drag area swallows their clicks and tooltips)", () => {
    const css = readFileSync(join(desktop, "src", "renderer", "styles", "07-compact-chrome.css"), "utf8");
    const rule = css.split("}").map((block) => block.trim()).find((block) => block.includes(".botcard-anchor,") && block.includes("no-drag"));
    expect(rule).toBeDefined();
    for (const selector of [".botcard-anchor", ".topbar-full .topbar-chips", ".topbar-full .chat-heads"]) expect(rule!.split("{")[0]).toContain(selector);
  });
});

describe("the hover gate", () => {
  it("opens at once, closes only after the delay, and not when the pointer came back in time", () => {
    vi.useFakeTimers();
    try {
      const seen: boolean[] = [];
      const gate = createHoverGate((open) => seen.push(open));
      gate.enter();
      expect(seen).toEqual([true]);
      gate.leave();
      vi.advanceTimersByTime(HIDE_DELAY_MS - 1);
      expect(seen).toEqual([true]);
      gate.enter(); // a slip off the edge: back before the delay
      vi.advanceTimersByTime(HIDE_DELAY_MS * 2);
      expect(seen).toEqual([true]);
      gate.leave();
      vi.advanceTimersByTime(HIDE_DELAY_MS);
      expect(seen).toEqual([true, false]);
    } finally { vi.useRealTimers(); }
  });
  it("cancel drops a pending close", () => {
    vi.useFakeTimers();
    try {
      const seen: boolean[] = [];
      const gate = createHoverGate((open) => seen.push(open));
      gate.enter(); gate.leave(); gate.cancel();
      vi.advanceTimersByTime(HIDE_DELAY_MS * 2);
      expect(seen).toEqual([true]);
    } finally { vi.useRealTimers(); }
  });
});

describe("the attention chips", () => {
  it("count what waits on you (approvals and open questions), the running workers and today's failed ones not yet opened", () => {
    const bot = { ...base, approvals: 1, subagentRows: [worker("r1", "running"), worker("r2", "running"), worker("f1", "failed"), worker("f2", "failed"), worker("ok", "completed")] };
    expect(attentionChips(bot, 2, now, new Set())).toEqual([{ kind: "waiting", count: 3 }, { kind: "running", count: 2 }, { kind: "failed", count: 2 }]);
    expect(attentionChips(bot, 0, now, new Set(["f1", "f2"]))).toEqual([{ kind: "waiting", count: 1 }, { kind: "running", count: 2 }]);
  });
  it("are none for a quiet bot", () => {
    expect(attentionChips(base, 0, now, new Set())).toEqual([]);
  });
  it("draw the waiting chip as plain text and the worker chips as buttons that open the workers list", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onWorkers = vi.fn();
    const bot = { ...base, approvals: 1, subagentRows: [worker("r1", "running"), worker("f1", "failed")] };
    await act(async () => root.render(createElement(AttentionChips, { bot, waitingItems: 0, now, seenFailed: new Set<string>(), lang: "zh-Hant", onWorkers })));
    expect(host.querySelector('span.attn-chip[data-kind="waiting"]')?.textContent).toBe("等你回答");
    expect(host.querySelector('button.attn-chip[data-kind="running"]')?.textContent).toBe("1 worker 執行中");
    await act(async () => host.querySelector<HTMLButtonElement>('button.attn-chip[data-kind="failed"]')!.click());
    expect(onWorkers).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    host.remove();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });
});

describe("engines and icons", () => {
  it("lists each engine once, in the order of the heads", () => {
    expect(engineDots(["claude", "codex", "claude", "agy"]).map((dot) => dot.engine)).toEqual(["claude", "codex", "agy"]);
    expect(engineDots(["codex"])[0]).toEqual({ engine: "codex", name: "Codex" });
  });
  it("gives the Terminal and Routines buttons an icon and leaves other plugins' buttons as text", () => {
    expect(headerIcon("botling.terminal", "x")).toBe("terminal");
    expect(headerIcon("botling.routines", "x")).toBe("clock");
    expect(headerIcon("acme.other", "terminal")).toBe("terminal");
    expect(headerIcon("acme.other", "thing")).toBeNull();
  });
});

describe("TopBar", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => root.unmount());
    host.remove();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });
  const bar = () => host.querySelector<HTMLElement>(".topbar")!;
  const draw = (mode: "auto" | "always", expanded = false) => act(async () => root.render(createElement(TopBar, {
    mode, strip: createElement("span", { className: "the-strip" }, "strip"),
    children: createElement("button", { type: "button", className: "the-popover", "aria-expanded": expanded }, "bar"),
  })));
  // React derives onPointerEnter / onPointerLeave from pointerover / pointerout with a relatedTarget on the other side of the element.
  const enter = () => act(async () => { host.querySelector(".topbar-strip")!.dispatchEvent(new MouseEvent("pointerover", { bubbles: true, relatedTarget: document.body })); });
  const leave = () => act(async () => { host.querySelector(".topbar-strip")!.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body })); });

  it("does not open for a touch (a tap has no hover), only for a pointer that hovers", async () => {
    await draw("auto");
    await act(async () => {
      const event = new MouseEvent("pointerover", { bubbles: true, relatedTarget: document.body });
      Object.defineProperty(event, "pointerType", { value: "touch" });
      host.querySelector(".topbar-strip")!.dispatchEvent(event);
    });
    expect(bar().dataset.open).toBe("0");
    await enter();
    expect(bar().dataset.open).toBe("1");
  });

  it("lays itself over the native chat only while the full bar shows, and never in 'always' mode (the bar is in the flow there)", async () => {
    await draw("auto");
    expect(shellOverlayActive()).toBe(false);
    await enter();
    expect(shellOverlayActive()).toBe(true);
    await draw("always");
    expect(shellOverlayActive()).toBe(false);
  });

  // Hovering the strip must not blank the main chat or the browser page: the bar covers only its own box (plus the shadow below it),
  // and the native chat stays on screen until its picture is painted under the bar (no immediate hide, ShellOverlay.tsx).
  it("covers only the native views under its own box, and hands the chat over to its picture instead of hiding it at once", async () => {
    await draw("auto");
    const full = host.querySelector<HTMLElement>(".topbar-full")!;
    vi.spyOn(full, "getBoundingClientRect").mockReturnValue({ x: 240, y: 0, width: 600, height: 44, top: 0, left: 240, right: 840, bottom: 44 } as DOMRect);
    await enter();
    expect(shellOverlayActive()).toBe(true);
    expect(shellOverlayRevealImmediately()).toBe(false);
    // Brought up by hovering alone, so it leaves the keyboard in the chat.
    expect(shellOverlayHoverOnly()).toBe(true);
    // The chat column under the bar (it starts below the 24 px strip): covered.
    expect(shellOverlayActive({ x: 240, y: 24, width: 600, height: 700 })).toBe(true);
    // Only the shadow reaches it (a chat pushed down by a banner): still covered.
    expect(shellOverlayActive({ x: 240, y: 60, width: 600, height: 600 })).toBe(true);
    // The browser page beside the chat column, and a chat far below the bar and its shadow: not covered.
    expect(shellOverlayActive({ x: 840, y: 0, width: 400, height: 700 })).toBe(false);
    expect(shellOverlayActive({ x: 240, y: 200, width: 600, height: 500 })).toBe(false);
  });

  it("shows the strip and keeps the full bar closed until the pointer comes to it", async () => {
    await draw("auto");
    expect(host.querySelector(".topbar-strip .the-strip")).not.toBeNull();
    expect(bar().dataset.open).toBe("0");
    await enter();
    expect(bar().dataset.open).toBe("1");
  });

  it("folds after the pointer leaves, but not while a popover opened from the bar is open", async () => {
    vi.useFakeTimers();
    await draw("auto", true);
    expect(bar().dataset.open).toBe("1"); // held by the open popover with no pointer at all
    await draw("auto", false);
    expect(bar().dataset.open).toBe("0");
    await enter();
    expect(bar().dataset.open).toBe("1");
    await leave();
    await draw("auto", true); // a popover opened while the pointer was leaving
    await act(async () => { vi.advanceTimersByTime(HIDE_DELAY_MS + 10); });
    expect(bar().dataset.open).toBe("1");
    await draw("auto", false);
    expect(bar().dataset.open).toBe("0");
  });

  it("in 'always' mode keeps the full bar open in the flow, with no strip and a drag area", async () => {
    await draw("always");
    expect(bar().dataset.open).toBe("1");
    expect(bar().classList.contains("always")).toBe(true);
    expect(host.querySelector(".topbar-strip")).toBeNull();
    expect(host.querySelector(".topbar-full")?.classList.contains("drag")).toBe(true);
  });

  it("opens for keyboard focus inside it and folds when focus leaves (a mouse click's focus does not open it)", async () => {
    const matches = Element.prototype.matches;
    let visible = true;
    Element.prototype.matches = function (this: Element, selector: string) { return selector === ":focus-visible" ? visible : matches.call(this, selector); };
    try {
      await draw("auto");
      const button = host.querySelector<HTMLElement>(".the-popover")!;
      await act(async () => { button.dispatchEvent(new FocusEvent("focusin", { bubbles: true })); });
      expect(bar().dataset.open).toBe("1");
      await act(async () => { button.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null })); });
      expect(bar().dataset.open).toBe("0");
      visible = false;
      await act(async () => { button.dispatchEvent(new FocusEvent("focusin", { bubbles: true })); });
      expect(bar().dataset.open).toBe("0");
    } finally { Element.prototype.matches = matches; }
  });

  it("stays open while focus moves between its own controls", async () => {
    const matches = Element.prototype.matches;
    Element.prototype.matches = function (this: Element, selector: string) { return selector === ":focus-visible" ? true : matches.call(this, selector); };
    try {
      await draw("auto");
      const button = host.querySelector<HTMLElement>(".the-popover")!;
      await act(async () => { button.dispatchEvent(new FocusEvent("focusin", { bubbles: true })); });
      await act(async () => { button.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: host.querySelector(".topbar-strip") })); });
      expect(bar().dataset.open).toBe("1");
    } finally { Element.prototype.matches = matches; }
  });

  it("never marks the auto-hide bar as a drag area (a drag area swallows the hover that opens it)", async () => {
    await draw("auto");
    expect(host.querySelector(".topbar-full")?.classList.contains("drag")).toBe(false);
    expect(host.querySelector(".topbar-strip")?.classList.contains("drag")).toBe(false);
  });
});
