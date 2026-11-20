// @vitest-environment jsdom
// The card shelf as drawn (src/shelf-view.ts), without a chat page: tiles, the cap, the orange marks,
// click to expand in place, ↗ to the original message and "See current". The components themselves are
// the chat page's; here `page.component` is a stand-in that records how it was asked.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatState, ComponentInfo, DisplayView, MessageView } from "../../../../Web/src/types";
import type { PlacedContext } from "../../../../Web/src/decorations";
import { setLanguage } from "../../../../Web/src/i18n";
import { setPage } from "../src/page";
import { SHELF_STALE_AFTER_MS } from "../src/shelf";
import { CatchUpShelf } from "../src/shelf-view";
import type { CatchUpView } from "../src/types";
import { catchupCSS } from "./page";

const NOW = Date.UTC(2026, 10, 20, 12, 0, 0);
const message = (id: string, extra: Partial<MessageView> = {}): MessageView => ({
  id, role: "bot", text: `text ${id}`, stamp: null, avatar: null, choices: null, chosen: null, answer: null, open: false,
  attachments: null, replyTo: null, replyPreview: null, openable: false, sourceAuthor: "botling", sourceEngine: "claude", ...extra,
});
const card = (name: string, extra: Partial<DisplayView> = {}): DisplayView => ({ name, data: `{"n":"${name}"}`, ...extra });
const info = (sizes?: string[]): ComponentInfo => ({ template: "<p></p>", version: 1, working: false, updated: false, hasPrevious: false, ...(sizes ? { sizes: sizes as ComponentInfo["sizes"] } : {}) });
const asked: { name: string; size?: string; live?: { messageId: string; index: number }; command: string | null | undefined }[] = [];
const reveal = vi.fn();
let shelf: CatchUpShelf;

const draw = (messages: MessageView[], extra: Partial<CatchUpView> = {}, components: Record<string, ComponentInfo> = {}, now = NOW) => {
  const state = { botID: "bot", botName: "Garden", messages, working: false, avatar: "", placeholder: "", pendingFiles: [], replyingTo: null, components } as ChatState;
  const context = { state, row: () => null, find: () => null, redraw() {}, openTask() {}, reveal, revealed: () => true } as unknown as PlacedContext;
  const view: CatchUpView = { key: "k", ids: messages.map((m) => m.id), count: messages.length, state: "ready", bullets: ["x"], model: "m", ...extra };
  shelf.update(view, context, now);
  return shelf.element;
};
const tiles = () => [...shelf.element.querySelectorAll<HTMLElement>(".shelf-tile")];

beforeEach(() => {
  setLanguage("en");
  asked.length = 0; reveal.mockClear();
  setPage({
    component: (name, _info, display, _key, options) => {
      asked.push({ name, ...(options?.size ? { size: options.size } : {}), ...(options?.live ? { live: options.live } : {}), command: display.command ?? null });
      const el = document.createElement("div"); el.className = `drawn-${name}`; return el;
    },
  });
  shelf = new CatchUpShelf();
});

describe("the shelf", () => {
  it("is empty (nothing drawn) when the summary covers no cards", () => {
    const el = draw([message("a")]);
    expect(el.hidden).toBe(true);
    expect(tiles()).toHaveLength(0);
  });

  it("draws a tile per card under a count, with the card's name, who and when", () => {
    draw([message("a", { displays: [card("usage")] })], { postedAt: { a: NOW - 60_000 } });
    expect(shelf.element.hidden).toBe(false);
    expect(shelf.element.querySelector(".shelf-count")?.textContent).toContain("1");
    const tile = tiles()[0]!;
    expect(tile.querySelector(".shelf-title")?.textContent).toBe("usage");
    expect(tile.querySelector(".shelf-who")?.textContent).toContain("botling");
    expect(tile.querySelector("time.shelf-time")?.textContent).toMatch(/\d{1,2}:\d{2}/);
  });

  it("shows four tiles and \"+N more\"; pressing it shows them all, and \"Show fewer\" folds them again", () => {
    const messages = Array.from({ length: 7 }, (_, i) => message(`m${i}`, { displays: [card(`c${i}`)] }));
    draw(messages);
    expect(tiles()).toHaveLength(4);
    const more = shelf.element.querySelector<HTMLButtonElement>('[data-shelf="more"]')!;
    expect(more.textContent).toContain("+3 more");
    more.click(); draw(messages);
    expect(tiles()).toHaveLength(7);
    shelf.element.querySelector<HTMLButtonElement>('[data-shelf="more"]')!.click(); draw(messages);
    expect(tiles()).toHaveLength(4);
  });

  it("\"Show fewer\" is only offered while there is something to fold", () => {
    const messages = Array.from({ length: 7 }, (_, i) => message(`m${i}`, { displays: [card(`c${i}`)] }));
    draw(messages);
    shelf.element.querySelector<HTMLButtonElement>('[data-shelf="more"]')!.click();
    expect(shelf.element.querySelector('[data-shelf="more"]')?.textContent).toContain("Show fewer");
    draw(messages.slice(0, 3));
    expect(shelf.element.querySelector('[data-shelf="more"]')).toBeNull();
  });

  it("a card that left the shelf is drawn afresh when it comes back, and its size watcher is let go (also when the shelf is cleared)", () => {
    const disconnected: string[] = [];
    let made = 0;
    vi.stubGlobal("ResizeObserver", class { id = `o${++made}`; observe() {} disconnect() { disconnected.push(this.id); } });
    try {
      const a = message("a", { displays: [card("one")] }), b = message("b", { displays: [card("two")] });
      draw([a, b]);
      expect(made).toBe(2);
      draw([a]);
      expect(disconnected).toEqual(["o2"]);
      asked.length = 0;
      draw([a, b]);
      expect(asked.map((x) => x.name)).toEqual(["two"]);
      shelf.clear();
      expect(disconnected).toHaveLength(3);
    } finally { vi.unstubAllGlobals(); }
  });

  it("a card that needs your decision comes first with the orange mark", () => {
    draw([message("a", { displays: [card("plain")] }), message("b", { displays: [card("cmd", { status: "approve", command: "x" })] })]);
    expect(tiles().map((t) => t.dataset.name)).toEqual(["cmd", "plain"]);
    expect(tiles()[0]!.classList.contains("decision")).toBe(true);
    expect(tiles()[0]!.querySelector(".shelf-decision")?.textContent).toContain("Waiting for you");
    expect(tiles()[1]!.classList.contains("decision")).toBe(false);
  });

  it("a component with a small size is drawn at it; one without is drawn whole and scaled down", () => {
    draw([message("a", { displays: [card("meter"), card("report")] })], {}, { meter: info(["2x2", "1x1"]), report: info(["2x2"]) });
    expect(asked).toEqual([{ name: "meter", size: "1x1", command: null }, { name: "report", command: null }]);
    expect(tiles().map((t) => t.querySelector(".shelf-preview")?.getAttribute("data-mode"))).toEqual(["small", "scaled"]);
  });

  it("a page that throws drawing a card still leaves the tile with its saved data; a long saved text is cut", () => {
    setPage({ component: () => { throw new Error("boom"); } });
    draw([message("a", { displays: [card("gone", { data: "{\"rows\":3}" })] }), message("b", { displays: [card("long", { data: "x".repeat(1000) })] })]);
    expect(tiles().find((t) => t.dataset.name === "gone")!.querySelector(".shelf-preview")?.textContent).toContain("rows");
    const long = tiles().find((t) => t.dataset.name === "long")!.querySelector(".shelf-saved")!.textContent!;
    expect(long.length).toBe(401);
    expect(long.endsWith("…")).toBe(true);
  });

  it("a card the page cannot draw shows its saved data instead of an empty tile", () => {
    setPage({ component: () => null });
    draw([message("a", { displays: [card("gone", { data: "{\"rows\":3}" })] })]);
    expect(tiles()[0]!.querySelector(".shelf-preview")?.textContent).toContain("rows");
  });
});

describe("old snapshots", () => {
  it("a snapshot older than the threshold turns its time orange and offers \"See current\"; a fresh one does neither", () => {
    draw([message("old", { displays: [card("a")] }), message("new", { displays: [card("b")] })], { postedAt: { old: NOW - SHELF_STALE_AFTER_MS - 1, new: NOW - 60_000 } });
    const [old, fresh] = tiles().sort((x, y) => x.dataset.name!.localeCompare(y.dataset.name!));
    expect(old!.querySelector("time.shelf-time")?.classList.contains("stale")).toBe(true);
    expect(old!.querySelector('[data-shelf="current"]')?.textContent).toContain("See current");
    expect(fresh!.querySelector("time.shelf-time")?.classList.contains("stale")).toBe(false);
    expect(fresh!.querySelector('[data-shelf="current"]')).toBeNull();
  });

  it("\"See current\" on a command card draws it live (its command kept); on any other card it jumps to the message in the chat", () => {
    const stale = NOW - SHELF_STALE_AFTER_MS - 1;
    draw([message("a", { displays: [card("cmdcard", { command: "date", folder: "/p" })] }), message("b", { displays: [card("plain")] })], { postedAt: { a: stale, b: stale } });
    asked.length = 0;
    const current = (name: string) => tiles().find((t) => t.dataset.name === name)!.querySelector<HTMLButtonElement>('[data-shelf="current"]')!;
    current("plain").click();
    expect(reveal).toHaveBeenCalledWith("b");
    expect(asked).toEqual([]);
    current("cmdcard").click();
    expect(reveal).toHaveBeenCalledTimes(1);
    expect(asked).toEqual([{ name: "cmdcard", live: { messageId: "a", index: 0 }, command: "date" }]);
  });

  it("a snapshot is drawn from its stored data, not live", () => {
    draw([message("a", { displays: [card("cmdcard", { command: "date" })] })]);
    expect(asked).toEqual([{ name: "cmdcard", command: "date" }]);
    expect(asked[0]!.live).toBeUndefined();
  });
});

describe("clicking", () => {
  it("a tile expands in place (the whole card at the chat's size) and folds back on a second press", () => {
    draw([message("a", { displays: [card("meter")] })], {}, { meter: info(["1x1"]) });
    expect(asked.at(-1)!.size).toBe("1x1");
    tiles()[0]!.querySelector<HTMLElement>(".shelf-preview")!.click();
    expect(tiles()[0]!.classList.contains("open")).toBe(true);
    expect(asked.at(-1)).toEqual({ name: "meter", command: null });
    tiles()[0]!.querySelector<HTMLElement>(".shelf-preview")!.click();
    expect(tiles()[0]!.classList.contains("open")).toBe(false);
    expect(asked.at(-1)!.size).toBe("1x1");
    expect(reveal).not.toHaveBeenCalled();
  });

  it("a live card is the whole card at the chat's size (its own buttons can be pressed), spans the row and has a Fold button that goes back to the snapshot", () => {
    const stale = NOW - SHELF_STALE_AFTER_MS - 1;
    draw([message("a", { displays: [card("other"), card("cmdcard", { command: "date", folder: "/p" })] })], { postedAt: { a: stale } }, { cmdcard: info(["1x1"]) });
    const current = () => tiles().find((t) => t.dataset.name === "cmdcard")!;
    current().querySelector<HTMLButtonElement>('[data-shelf="current"]')!.click();
    expect(current().classList.contains("live")).toBe(true);
    // Drawn live it is no snapshot any more: no orange mark, no second "See current".
    expect(current().classList.contains("stale")).toBe(false);
    expect(current().querySelector('[data-shelf="current"]')).toBeNull();
    expect(current().querySelector(".shelf-preview")?.getAttribute("data-mode")).toBe("full");
    expect(asked.at(-1)).toEqual({ name: "cmdcard", live: { messageId: "a", index: 1 }, command: "date" });
    current().querySelector<HTMLButtonElement>('[data-shelf="fold"]')!.click();
    expect(current().classList.contains("live")).toBe(false);
    expect(current().querySelector(".shelf-preview")?.getAttribute("data-mode")).toBe("small");
    expect(current().querySelector('[data-shelf="fold"]')).toBeNull();
    expect(current().querySelector('[data-shelf="current"]')).not.toBeNull();
  });

  it("a press on the card's own button (↻, Allow) is the card's: it does not fold or open the tile; the tile's name and the Fold button do", () => {
    draw([message("a", { displays: [card("meter")] })]);
    const preview = () => tiles()[0]!.querySelector<HTMLElement>(".shelf-preview")!;
    preview().click();
    expect(tiles()[0]!.classList.contains("open")).toBe(true);
    const bar = document.createElement("div"); bar.className = "command-card";
    const refresh = document.createElement("button"); bar.append(refresh); preview().append(bar);
    refresh.click();
    expect(tiles()[0]!.classList.contains("open")).toBe(true);
    tiles()[0]!.querySelector<HTMLButtonElement>('[data-shelf="fold"]')!.click();
    expect(tiles()[0]!.classList.contains("open")).toBe(false);
    tiles()[0]!.querySelector<HTMLElement>(".shelf-title")!.click();
    expect(tiles()[0]!.classList.contains("open")).toBe(true);
    tiles()[0]!.querySelector<HTMLElement>(".shelf-title")!.click();
    expect(tiles()[0]!.classList.contains("open")).toBe(false);
  });

  it("↗ jumps to the original message and does not expand the tile", () => {
    draw([message("a", { displays: [card("meter")] })]);
    tiles()[0]!.querySelector<HTMLButtonElement>('[data-shelf="jump"]')!.click();
    expect(reveal).toHaveBeenCalledWith("a");
    expect(tiles()[0]!.classList.contains("open")).toBe(false);
  });

  it("an update with the same cards keeps the drawn tile (no redraw of its component)", () => {
    const messages = [message("a", { displays: [card("meter")] })];
    draw(messages);
    const before = tiles()[0]!;
    asked.length = 0;
    draw(messages);
    expect(tiles()[0]).toBe(before);
    expect(asked).toEqual([]);
  });
});

describe("its look", () => {
  const rule = (selector: string) => catchupCSS.match(new RegExp(`${selector.replace(/[.\[\]="]/g, "\\$&")}\\s*\\{[^}]*\\}`))?.[0] ?? "";
  it("uses the app's own tokens (no invented colours) and puts a decision's border in orange", () => {
    expect(rule(".shelf-tile.decision")).toMatch(/border-color:\s*var\(--orange-line\)/);
    expect(rule(".shelf-time.stale")).toMatch(/var\(--orange-text\)/);
    expect(catchupCSS.match(/\.shelf-[\w-]*[^{]*\{[^}]*\}/g)!.join("")).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it("a small tile's frame does not take the press and is cut short (a core that ignores the size draws the chat's); a live or opened tile spans the row", () => {
    expect(rule('.shelf-preview[data-mode="small"] .shelf-stage')).toMatch(/pointer-events:\s*none/);
    expect(rule('.shelf-preview[data-mode="small"]')).toMatch(/max-height:\s*\d+px/);
    expect(catchupCSS).toMatch(/\.shelf-tile\.open,\s*\.shelf-tile\.live\s*\{[^}]*grid-column:\s*1 \/ -1/);
  });
});
