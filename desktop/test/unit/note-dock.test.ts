// The Note tab's quick chat (note-dock.ts): which tab offers the bubble, and when the docked chat stays open.
import { describe, expect, it } from "vitest";
import type { BotView } from "../../src/contract";
import { dockChatBot, dockable, docked, dockKey, jumpInPlace, keepDock, NOTE_PLUGIN, toggleDock } from "../../src/renderer/note-dock";
import type { MainTab } from "../../src/renderer/main-tabs";

const tab = (plugin: string, id = "note"): MainTab => ({ plugin, id, title: "Note", forRole: "any" } as MainTab);
const note = tab(NOTE_PLUGIN);
const board = tab("botling.whiteboard", "board");

describe("dockable tabs", () => {
  it("is the Note tab only", () => {
    expect(dockable(note)).toBe(true);
    expect(dockable(board)).toBe(false);
    expect(dockable(null)).toBe(false);
  });
  it("keys the dock by bot and tab, and offers none on Chat, another tab or a worker's page", () => {
    expect(dockKey("b1", note, false)).toBe(`b1/${NOTE_PLUGIN}/note`);
    expect(dockKey("b1", null, false)).toBeNull();
    expect(dockKey("b1", board, false)).toBeNull();
    expect(dockKey("b1", note, true)).toBeNull();
    expect(dockKey(null, note, false)).toBeNull();
  });
});

describe("the docked chat", () => {
  const key = dockKey("b1", note, false);
  it("the bubble opens it and closes it again", () => {
    const open = toggleDock(null, key);
    expect(docked(open, key)).toBe(true);
    expect(docked(toggleDock(open, key), key)).toBe(false);
    // No Note shown: nothing to open.
    expect(toggleDock(null, null)).toBeNull();
  });
  it("closes on another tab or bot, and the Note comes back without it", () => {
    const open = toggleDock(null, key);
    expect(keepDock(open, key)).toBe(open);
    const away = keepDock(open, null);
    expect(away).toBeNull();
    expect(docked(keepDock(away, key), key)).toBe(false);
    expect(keepDock(open, dockKey("b2", note, false))).toBeNull();
    expect(docked(open, dockKey("b2", note, false))).toBe(false);
  });
});

// botling.openChat(botId, messageId) from a tab with the floating chat (the reading coach's paper tab): the tab stays and
// its chat opens over it at that line; anything else shows the bot's Chat as openChat always did.
describe("going to a chat line from a tab", () => {
  const key = dockKey("b1", note, false);
  it("stays on the bot's own tab that offers the floating chat", () => {
    expect(jumpInPlace("b1", "b1", key, "m1")).toBe(true);
  });
  it("jumps to bound bot lines in place and opens Chat for an owner line", () => {
    const source = { kind: "view", plugin: note.plugin, view: note.id } as const;
    const child = { id: "child", parent: "b1", tab: { owner: "b1", tabId: "T-577eddda-d24a-4050-b958-4265e6ef7fd2", source } } as BotView;
    const shown = dockChatBot([child], "b1", note, key);
    expect(jumpInPlace(shown, "child", key, "child-line")).toBe(true);
    expect(jumpInPlace(shown, "b1", key, "owner-line")).toBe(false);
  });
  it("shows Chat for another bot, a tab without the floating chat, or no line", () => {
    expect(jumpInPlace("b2", "b1", key, "m1")).toBe(false);
    expect(jumpInPlace("b1", "b1", null, "m1")).toBe(false);
    expect(jumpInPlace("b1", "b1", key, undefined)).toBe(false);
    expect(jumpInPlace(null, "b1", key, "m1")).toBe(false);
  });
});
