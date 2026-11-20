// @vitest-environment jsdom
// The card shelf's rules (src/shelf.ts, no DOM): which cards a summary's covered messages hold, their order
// (decisions first), the cap of four, small size or scaled whole card, when a snapshot is stale, and where
// "See current" and ↗ lead. The host side stamps each card's message with its time (catchup.ts `cardPostedAt`).
import { describe, expect, it } from "vitest";
import type { ComponentInfo, DisplayView, MessageView } from "../../../../Web/src/types";
import { CatchUps, cardPostedAt, type ChatRecord } from "../src/catchup";
import {
  SHELF_MAX_TILES, SHELF_STALE_AFTER_MS, collectShelfCards, currentAction, isStale, jumpTarget, orderShelf, postedLabel, shelfSlice, tileMode,
} from "../src/shelf";
import type { CatchUpView } from "../src/types";
import { toSwiftDate } from "../src/util";

const message = (id: string, extra: Partial<MessageView> = {}): MessageView => ({
  id, role: "bot", text: `text ${id}`, stamp: null, avatar: null, choices: null, chosen: null, answer: null, open: false,
  attachments: null, replyTo: null, replyPreview: null, openable: false, ...extra,
});
const card = (name: string, extra: Partial<DisplayView> = {}): DisplayView => ({ name, data: `{"n":"${name}"}`, ...extra });
const view = (ids: string[], extra: Partial<CatchUpView> = {}): CatchUpView => ({ key: "k", ids, count: ids.length, state: "ready", bullets: ["x"], model: "m", ...extra });
const info = (sizes?: string[]): ComponentInfo => ({ template: "<p></p>", version: 1, working: false, updated: false, hasPrevious: false, ...(sizes ? { sizes: sizes as ComponentInfo["sizes"] } : {}) });
const NOW = Date.UTC(2026, 10, 20, 12, 0, 0);

describe("collecting the cards of the covered messages", () => {
  it("takes the displays of the messages the summary covers, in chat order, and nothing from outside the range", () => {
    const messages = [
      message("a", { displays: [card("usage"), card("progress")] }),
      message("outside", { displays: [card("secret")] }),
      message("b", { display: card("legacy") }),
      message("c"),
    ];
    const cards = collectShelfCards(view(["a", "b", "c"]), messages, null);
    expect(cards.map((c) => [c.messageId, c.index, c.display.name])).toEqual([["a", 0, "usage"], ["a", 1, "progress"], ["b", 0, "legacy"]]);
    expect(new Set(cards.map((c) => c.id)).size).toBe(3);
  });

  it("a card the chat draws nothing for (status empty) is not on the shelf; no covered cards, no shelf", () => {
    const messages = [message("a", { displays: [card("gone", { status: "empty" }), card("kept")] }), message("b")];
    expect(collectShelfCards(view(["a", "b"]), messages, null).map((c) => c.display.name)).toEqual(["kept"]);
    expect(collectShelfCards(view(["b"]), messages, null)).toEqual([]);
  });

  it("each card carries the time its message was posted; a missing time stays null (never stale); \"constructor\" and \"__proto__\" are ids, not built-ins", () => {
    const messages = [message("a", { displays: [card("x")] }), message("constructor", { displays: [card("y")] }), message("__proto__", { displays: [card("z")] })];
    const cards = collectShelfCards(view(["a", "constructor", "__proto__"]), messages, { a: 1234 });
    expect(cards.map((c) => c.postedAt)).toEqual([1234, null, null]);
    expect(collectShelfCards(view(["a"]), messages, undefined)[0]!.postedAt).toBeNull();
  });

  it("a time that is not a number (a string, NaN) is no time", () => {
    const messages = [message("a", { displays: [card("x")] }), message("b", { displays: [card("y")] })];
    expect(collectShelfCards(view(["a", "b"]), messages, { a: "12" as unknown as number, b: Number.NaN }).map((c) => c.postedAt)).toEqual([null, null]);
  });

  it("a card that needs your decision: a command card waiting for Allow, or a card under a message still waiting for your pick", () => {
    const messages = [
      message("a", { displays: [card("plain"), card("cmd", { status: "approve", command: "x" })] }),
      message("b", { open: true, displays: [card("asked")] }),
    ];
    expect(collectShelfCards(view(["a", "b"]), messages, null).map((c) => [c.display.name, c.needsDecision])).toEqual([["plain", false], ["cmd", true], ["asked", true]]);
  });
});

describe("order and the cap", () => {
  const cards = (flags: boolean[]) => collectShelfCards(view(flags.map((_, i) => `m${i}`)), flags.map((d, i) => message(`m${i}`, { open: d, displays: [card(`c${i}`)] })), null);

  it("decisions come first; inside each group the chat's order is kept", () => {
    expect(orderShelf(cards([false, true, false, true])).map((c) => c.display.name)).toEqual(["c1", "c3", "c0", "c2"]);
    expect(orderShelf([])).toEqual([]);
  });

  it("at most four tiles, then \"+N more\"; expanded shows all", () => {
    expect(SHELF_MAX_TILES).toBe(4);
    const seven = cards(new Array(7).fill(false));
    expect(shelfSlice(seven, false)).toMatchObject({ more: 3 });
    expect(shelfSlice(seven, false).shown).toHaveLength(4);
    expect(shelfSlice(seven, true)).toMatchObject({ more: 0 });
    expect(shelfSlice(seven, true).shown).toHaveLength(7);
    expect(shelfSlice(seven.slice(0, 4), false)).toMatchObject({ more: 0 });
    expect(shelfSlice(seven.slice(0, 4), false).shown).toHaveLength(4);
    expect(shelfSlice(seven.slice(0, 5), false)).toMatchObject({ more: 1 });
  });

  it("an ordering never hides a decision behind \"+N more\"", () => {
    const flags = new Array(9).fill(false); flags[8] = true;
    expect(shelfSlice(orderShelf(cards(flags)), false).shown[0]!.display.name).toBe("c8");
  });
});

describe("small size or the whole card scaled", () => {
  it("a component that names a 1x1 or 2x1 size is drawn at it (1x1 first); the rest are scaled whole cards", () => {
    expect(tileMode(info(["2x2", "1x1"]))).toEqual({ kind: "small", size: "1x1" });
    expect(tileMode(info(["4x2", "2x1"]))).toEqual({ kind: "small", size: "2x1" });
    expect(tileMode(info(["2x1", "1x1"]))).toEqual({ kind: "small", size: "1x1" });
    expect(tileMode(info(["2x2", "4x2"])).kind).toBe("scaled");
    expect(tileMode(info(["1x2"])).kind).toBe("scaled");
  });

  it("no Sizes line (the 2x2 default), no library entry: scaled", () => {
    expect(tileMode(info()).kind).toBe("scaled");
    expect(tileMode(info([])).kind).toBe("scaled");
    expect(tileMode(undefined).kind).toBe("scaled");
  });
});

describe("stale snapshots", () => {
  it("the threshold is 2 hours; older than it (or exactly it) is stale, newer is not", () => {
    expect(SHELF_STALE_AFTER_MS).toBe(2 * 60 * 60 * 1000);
    expect(isStale(NOW - SHELF_STALE_AFTER_MS, NOW)).toBe(true);
    expect(isStale(NOW - SHELF_STALE_AFTER_MS + 1, NOW)).toBe(false);
    expect(isStale(NOW - 5 * SHELF_STALE_AFTER_MS, NOW)).toBe(true);
  });

  it("no time known is never stale; a time ahead of now (clock skew) is not stale", () => {
    expect(isStale(null, NOW)).toBe(false);
    expect(isStale(NOW + 10 * SHELF_STALE_AFTER_MS, NOW)).toBe(false);
  });

  it("the label is the time of day for today and carries the date for another day", () => {
    expect(postedLabel(NOW - 60_000, NOW, "en")).toMatch(/\d{1,2}:\d{2}/);
    expect(postedLabel(NOW - 3 * 24 * 3600_000, NOW, "en").length).toBeGreaterThan(postedLabel(NOW - 60_000, NOW, "en").length);
    expect(postedLabel(null, NOW, "en")).toBe("");
  });
});

describe("where \"See current\" and ↗ lead", () => {
  it("a command card is refreshed in place; any other card jumps to the live one; ↗ always names the original message", () => {
    const [plain, command] = collectShelfCards(view(["a"]), [message("a", { displays: [card("p"), card("c", { command: "date" })] })], null);
    expect(currentAction(plain!)).toBe("jump");
    expect(currentAction(command!)).toBe("refresh");
    expect(jumpTarget(plain!)).toBe("a");
    expect(jumpTarget(command!)).toBe("a");
  });
});

describe("the host stamps each card's message with its time", () => {
  const record = (id: string, date: number, displays?: unknown): ChatRecord => ({ id, role: "bot", text: id, date, ...(displays ? { displays } : {}) });

  it("only messages that hold cards, in epoch ms; ids such as \"constructor\" and \"__proto__\" stay plain keys", () => {
    const t = toSwiftDate(NOW);
    const times = cardPostedAt([record("a", t, [{ name: "x", data: "{}" }]), record("b", t), record("c", t, []), record("constructor", t, [{ name: "y", data: "{}" }]), record("__proto__", t, [{ name: "z", data: "{}" }])]);
    expect(Object.keys(times).sort()).toEqual(["__proto__", "a", "constructor"]);
    expect(Object.hasOwn(times, "a") && times.a).toBe(NOW);
    expect(Object.getPrototypeOf(times)).toBe(Object.prototype);
  });

  it("a summary's view carries them for the messages it covers (not for others)", () => {
    const t = toSwiftDate(NOW);
    const records = [record("u", t - 10), record("a", t, [{ name: "x", data: "{}" }]), record("b", t), record("c", t), record("d", t, [{ name: "y", data: "{}" }]), record("out", t)];
    const catchUps = new CatchUps({
      cache: { get: () => ({ bullets: ["done"], model: "m", date: 0 }), store() {} } as never,
      summarizer: null, settings: () => ({ catchUpEnabled: true, catchUpThreshold: 1, intervalSummaryEnabled: false, intervalSummaryThreshold: 3, model: "m", engine: "codex", writingPrompt: null }),
      language: () => "en", changed() {},
    });
    catchUps.arrive({ id: "chat", name: "Garden", records: records.slice(0, 5), unread: 4 });
    const data = catchUps.views({ id: "chat", name: "Garden", records, unread: 4 }).catchUp!;
    expect(data.ids).toEqual(["a", "b", "c", "d"]);
    expect(data.postedAt).toEqual({ a: NOW, d: NOW });
  });
});
