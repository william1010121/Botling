// @vitest-environment jsdom
// Shell UI primitives (renderer/ui/, card F11a): keyboard, focus and dismissal behavior in jsdom — no window, no real focus.
// jsdom has no platform `<dialog>.showModal()` or `popover`, so each primitive is exercised twice: without them (the fallback path) and
// with a small stand-in installed on the prototypes (the platform path). Nothing in the shell imports the primitives yet.
import { act, createElement, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { shellOverlayActive } from "../../src/renderer/ShellOverlay";
import { Dialog } from "../../src/renderer/ui/Dialog";
import { Menu, stepEnabled, typeAheadMatch, type MenuItem, type MenuProps } from "../../src/renderer/ui/Menu";
import { Popover, placePopover } from "../../src/renderer/ui/Popover";
import { isOutside, useDismiss } from "../../src/renderer/ui/use-dismiss";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  document.body.innerHTML = "";
});

function mount(node: ReactNode) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(node));
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  return { host, root, render: (next: ReactNode) => act(() => root.render(next)) };
}

const key = (target: Element, name: string, init: KeyboardEventInit = {}) =>
  act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init })); });
const press = (target: Element) => act(() => { target.dispatchEvent(new Event("pointerdown", { bubbles: true })); });

/** `showModal`, `close`, `showPopover` and `hidePopover` as a platform would have them; removed again after the test. */
function installPlatform() {
  const calls: string[] = [];
  const dialog = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
  const element = HTMLElement.prototype as unknown as Record<string, unknown>;
  dialog.showModal = function (this: HTMLDialogElement) { calls.push("showModal"); this.setAttribute("open", ""); };
  dialog.close = function (this: HTMLDialogElement) { calls.push("close"); this.removeAttribute("open"); this.dispatchEvent(new Event("close")); };
  element.showPopover = function () { calls.push("showPopover"); };
  element.hidePopover = function () { calls.push("hidePopover"); };
  cleanups.push(() => { delete dialog.showModal; delete dialog.close; delete element.showPopover; delete element.hidePopover; });
  return calls;
}

describe("useDismiss", () => {
  function Probe({ open, onDismiss }: { open: boolean; onDismiss: (reason: string) => void }) {
    const panel = useRef<HTMLDivElement>(null);
    useDismiss({ open, onDismiss, inside: [panel] });
    return createElement("div", null, createElement("div", { ref: panel, id: "panel" }, createElement("button", { id: "in" })), createElement("button", { id: "out" }));
  }

  it("dismisses on Escape and on a press outside, never on a press inside, and not while closed", () => {
    const seen: string[] = [];
    const { host, render } = mount(createElement(Probe, { open: false, onDismiss: (reason) => seen.push(reason) }));
    key(document.body, "Escape");
    press(host.querySelector("#out")!);
    expect(seen).toEqual([]);
    render(createElement(Probe, { open: true, onDismiss: (reason) => seen.push(reason) }));
    press(host.querySelector("#in")!);
    press(host.querySelector("#panel")!);
    expect(seen).toEqual([]);
    press(host.querySelector("#out")!);
    key(document.body, "Escape");
    expect(seen).toEqual(["outside", "escape"]);
  });

  it("leaves an Escape that something else already handled, and calls the newest callback", () => {
    const first = vi.fn();
    const second = vi.fn();
    const { render } = mount(createElement(Probe, { open: true, onDismiss: first }));
    render(createElement(Probe, { open: true, onDismiss: second }));
    const handled = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    handled.preventDefault();
    act(() => { document.body.dispatchEvent(handled); });
    expect(second).not.toHaveBeenCalled();
    key(document.body, "Escape");
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith("escape");
  });

  it("isOutside treats a missing or non-node target as outside", () => {
    expect(isOutside(null, [])).toBe(true);
    expect(isOutside(window, [{ current: document.body }])).toBe(true);
    expect(isOutside(document.body, [{ current: document.body }])).toBe(false);
  });
});

describe("Dialog", () => {
  function Harness({ guard, onChange }: { guard?: () => boolean; onChange?: (open: boolean) => void }) {
    const [open, setOpen] = useState(false);
    return createElement("div", null,
      createElement("button", { id: "trigger", onClick: () => setOpen(true) }, "open"),
      createElement(Dialog, {
        open,
        onOpenChange: (next: boolean) => { onChange?.(next); setOpen(next); },
        onRequestClose: guard,
        label: "Sample",
        children: createElement("div", { id: "panel" }, createElement("button", { id: "inside" }, "ok")),
      }));
  }
  const dialogOf = (host: HTMLElement) => host.querySelector("dialog")!;
  const openIt = (host: HTMLElement) => { const trigger = host.querySelector<HTMLButtonElement>("#trigger")!; trigger.focus(); act(() => trigger.click()); return trigger; };

  it("without a platform dialog: opens, closes on Escape and on a backdrop click (not a click inside), and returns focus", () => {
    const { host } = mount(createElement(Harness));
    expect(dialogOf(host).hasAttribute("open")).toBe(false);
    const trigger = openIt(host);
    expect(dialogOf(host).hasAttribute("open")).toBe(true);
    act(() => host.querySelector<HTMLElement>("#inside")!.click());
    expect(dialogOf(host).hasAttribute("open")).toBe(true);
    key(dialogOf(host), "Escape");
    expect(dialogOf(host).hasAttribute("open")).toBe(false);
    expect(document.activeElement).toBe(trigger);
    openIt(host);
    act(() => dialogOf(host).click());
    expect(dialogOf(host).hasAttribute("open")).toBe(false);
  });

  it("onRequestClose can keep it open for Escape and for the backdrop, and is asked once per request", () => {
    const guard = vi.fn(() => false);
    const changes: boolean[] = [];
    const { host } = mount(createElement(Harness, { guard, onChange: (next) => changes.push(next) }));
    openIt(host);
    key(dialogOf(host), "Escape");
    act(() => dialogOf(host).click());
    expect(guard).toHaveBeenCalledTimes(2);
    expect(changes).toEqual([]);
    expect(dialogOf(host).hasAttribute("open")).toBe(true);
    guard.mockReturnValue(true);
    key(dialogOf(host), "Escape");
    expect(changes).toEqual([false]);
  });

  it("with a platform dialog: showModal opens it, cancel (Escape) is taken over and asks once, a platform close is reported", () => {
    const calls = installPlatform();
    const changes: boolean[] = [];
    const { host } = mount(createElement(Harness, { onChange: (next) => changes.push(next) }));
    openIt(host);
    expect(calls).toEqual(["showModal"]);
    const cancel = new Event("cancel", { cancelable: true });
    act(() => { dialogOf(host).dispatchEvent(cancel); });
    expect(cancel.defaultPrevented).toBe(true);
    expect(changes).toEqual([false]);
    openIt(host);
    // A `<form method="dialog">` submit closes the element by itself: the caller still hears of it.
    act(() => { dialogOf(host).dispatchEvent(new Event("close")); });
    expect(changes).toEqual([false, false]);
    // The platform path reads `cancel`, not the key: a bare Escape keydown does not ask a second time.
    openIt(host);
    key(dialogOf(host), "Escape");
    expect(changes).toEqual([false, false]);
  });

  it("is a shell overlay while it is open, so the native chat view is hidden under it", () => {
    const { host } = mount(createElement(Harness));
    expect(shellOverlayActive()).toBe(false);
    openIt(host);
    expect(shellOverlayActive()).toBe(true);
    key(dialogOf(host), "Escape");
    expect(shellOverlayActive()).toBe(false);
  });

  it("drops its content when closed", () => {
    const { host } = mount(createElement(Harness));
    expect(host.querySelector("#panel")).toBeNull();
    openIt(host);
    expect(host.querySelector("#panel")).not.toBeNull();
  });
});

describe("placePopover", () => {
  const viewport = { width: 800, height: 600 };
  const size = { width: 200, height: 100 };
  const anchor = { left: 100, top: 100, width: 80, height: 20 };

  it("goes below the anchor, aligned to its start or its end", () => {
    expect(placePopover(anchor, size, viewport, "bottom-start")).toEqual({ left: 100, top: 124 });
    expect(placePopover(anchor, size, viewport, "bottom-end")).toEqual({ left: 0, top: 124 });
  });

  it("flips above when it does not fit below and fits above, and when it fits nowhere stays below, pulled up to fit the viewport", () => {
    expect(placePopover({ ...anchor, top: 560 }, size, viewport, "bottom-start").top).toBe(456);
    expect(placePopover({ ...anchor, top: 30 }, { width: 200, height: 580 }, { width: 800, height: 600 }, "bottom-start").top).toBe(20);
  });

  it("opens above when asked, and flips below when above has no room", () => {
    expect(placePopover({ ...anchor, top: 300 }, size, viewport, "top-start").top).toBe(196);
    expect(placePopover({ ...anchor, top: 50 }, size, viewport, "top-start").top).toBe(74);
  });

  it("stays inside the viewport", () => {
    expect(placePopover({ ...anchor, left: 700 }, size, viewport, "bottom-start").left).toBe(600);
    expect(placePopover({ ...anchor, left: -50 }, size, viewport, "bottom-start").left).toBe(0);
  });
});

describe("Popover", () => {
  function Harness({ onChange }: { onChange?: (open: boolean) => void }) {
    const [open, setOpen] = useState(true);
    const anchor = useRef<HTMLButtonElement>(null);
    return createElement("div", null,
      createElement("button", { id: "anchor", ref: anchor, onClick: () => setOpen((value) => !value) }),
      createElement("button", { id: "elsewhere" }),
      createElement(Popover, {
        open,
        onOpenChange: (next: boolean) => { onChange?.(next); setOpen(next); },
        anchor,
        className: "pop",
        role: "dialog",
        children: createElement("button", { id: "item" }),
      }));
  }

  it("uses the popover attribute, is placed from the anchor's box, and is a shell overlay while open", () => {
    const calls = installPlatform();
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return (this.id === "anchor" ? { left: 40, top: 10, width: 30, height: 20, right: 70, bottom: 30, x: 40, y: 10, toJSON() {} } : { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
    });
    cleanups.push(() => vi.restoreAllMocks());
    const { host } = mount(createElement(Harness));
    const popover = host.querySelector<HTMLElement>(".pop")!;
    expect(popover.getAttribute("popover")).toBe("manual");
    expect(calls).toContain("showPopover");
    expect([popover.style.position, popover.style.left, popover.style.top]).toEqual(["fixed", "40px", "34px"]);
    expect(shellOverlayActive()).toBe(true);
  });

  it("closes on Escape and on a press outside, but not on a press inside it or on its anchor", () => {
    const changes: boolean[] = [];
    const { host } = mount(createElement(Harness, { onChange: (next) => changes.push(next) }));
    press(host.querySelector("#item")!);
    press(host.querySelector("#anchor")!);
    expect(changes).toEqual([]);
    press(host.querySelector("#elsewhere")!);
    expect(changes).toEqual([false]);
    expect(host.querySelector(".pop")).toBeNull();
    expect(shellOverlayActive()).toBe(false);
  });

  it("closes on Escape", () => {
    const changes: boolean[] = [];
    mount(createElement(Harness, { onChange: (next) => changes.push(next) }));
    key(document.body, "Escape");
    expect(changes).toEqual([false]);
  });
});

describe("Menu", () => {
  const items: MenuItem[] = [
    { id: "copy", label: "Copy" },
    { id: "cut", label: "Cut", disabled: true },
    { id: "paste", label: "Paste" },
    { id: "delete", label: createElement("b", null, "Delete"), text: "Delete" },
  ];
  const itemEls = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>("[role=menuitem]")];
  const mountMenu = (extra: Partial<Pick<MenuProps, "onClose" | "autoFocus">> = {}) => {
    const chosen: string[] = [];
    const mounted = mount(createElement(Menu, { items, onSelect: (id: string) => chosen.push(id), label: "Edit", ...extra }));
    return { ...mounted, chosen, menu: mounted.host.querySelector<HTMLElement>("[role=menu]")! };
  };

  it("has the menu and menuitem roles, focuses the first enabled item, and keeps one item in the tab order", () => {
    const { host, menu } = mountMenu();
    expect(menu.getAttribute("aria-label")).toBe("Edit");
    expect(itemEls(host).map((el) => el.tabIndex)).toEqual([0, -1, -1, -1]);
    expect(document.activeElement).toBe(itemEls(host)[0]);
    expect(itemEls(host)[1]!.getAttribute("aria-disabled")).toBe("true");
  });

  it("does not take focus when autoFocus is off", () => {
    const { host } = mountMenu({ autoFocus: false });
    expect(document.activeElement).not.toBe(itemEls(host)[0]);
  });

  it("arrow keys move over enabled items and wrap; Home and End jump", () => {
    const { host, menu } = mountMenu();
    const at = () => itemEls(host).findIndex((el) => el === document.activeElement);
    key(menu, "ArrowDown");
    expect(at()).toBe(2);
    key(menu, "ArrowDown");
    key(menu, "ArrowDown");
    expect(at()).toBe(0);
    key(menu, "ArrowUp");
    expect(at()).toBe(3);
    key(menu, "Home");
    expect(at()).toBe(0);
    key(menu, "End");
    expect(at()).toBe(3);
    expect(itemEls(host).map((el) => el.tabIndex)).toEqual([-1, -1, -1, 0]);
  });

  it("Enter and Space choose the focused item; a click chooses; a disabled item is never chosen", () => {
    const { host, menu, chosen } = mountMenu();
    key(menu, "Enter");
    key(menu, "ArrowDown");
    key(menu, " ");
    act(() => itemEls(host)[1]!.click());
    act(() => itemEls(host)[3]!.click());
    expect(chosen).toEqual(["copy", "paste", "delete"]);
  });

  it("type-ahead focuses the next enabled item that starts with the typed text, skipping disabled ones", () => {
    // The typed text restarts after a pause: the clock is the test's, so the pause is a step of it, not a wait.
    vi.useFakeTimers({ toFake: ["Date"] });
    cleanups.push(() => vi.useRealTimers());
    const { host, menu } = mountMenu();
    const at = () => itemEls(host).findIndex((el) => el === document.activeElement);
    const pause = () => vi.setSystemTime(Date.now() + 2_000);
    key(menu, "d");
    expect(at()).toBe(3);
    pause();
    key(menu, "c");
    expect(at()).toBe(0);
    key(menu, "c");
    expect(at()).toBe(0);
    pause();
    key(menu, "p");
    key(menu, "a");
    expect(at()).toBe(2);
    pause();
    key(menu, "c");
    key(menu, "u");
    // "c" lands on Copy; "cu" would be Cut, which is disabled: focus stays where it is.
    expect(at()).toBe(0);
  });

  it("Escape asks to close only when onClose is given", () => {
    const onClose = vi.fn();
    const { menu } = mountMenu({ onClose });
    key(menu, "Escape");
    expect(onClose).toHaveBeenCalledTimes(1);
    const bare = mountMenu();
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { bare.menu.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(false);
  });

  it("stepEnabled and typeAheadMatch return -1 when nothing qualifies", () => {
    expect(stepEnabled([{ disabled: true }], 0, 1)).toBe(-1);
    expect(stepEnabled([], -1, 1)).toBe(-1);
    expect(typeAheadMatch(items, "zzz", 0)).toBe(-1);
    expect(typeAheadMatch(items, "CUT", 0)).toBe(-1);
  });
});
