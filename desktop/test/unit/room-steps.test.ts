// What is left of navigation v5 after sub bots were removed (sub-bot-nav.ts): a child chat's face (a /discuss room, a plugin's chat),
// ⌘[ / ⌘] between a project bot and the child chat you came from, and "New while you were in X". Pure logic.
import { describe, expect, it } from "vitest";
import type { BotView } from "../../src/contract";
import { childChatFace, leaveMark, newSinceMark, rememberRoom, roomStep } from "../../src/renderer/sub-bot-nav";

const base: BotView = { id: "p1", name: "botling", role: "manager", avatar: "square", folder: "/w", phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };
const child = (id: string, name: string, over: Partial<BotView> = {}): BotView => ({ ...base, id, name, role: "bot", parent: "p1", job: `${name} job`, ...over });

describe("a child chat's face", () => {
  it("has a steady tint and an initial even for odd names; a plugin's chat shows its tab icon", () => {
    const a = childChatFace(child("r", "release"));
    expect(a.initial).toBe("R");
    expect(childChatFace(child("r", "release")).tint).toBe(a.tint);
    expect(childChatFace(child("q", "  ")).initial).toBe("?");
    expect(a.tint).toBeGreaterThanOrEqual(0);
    expect(a.tint).toBeLessThan(6);
    expect(a.tabIcon).toBeUndefined();
    expect(childChatFace(child("t", "Paper", { tab: { owner: "p1", tabId: "coach", source: { kind: "view", plugin: "reading-coach", view: "coach" } } })).tabIcon).toBe("doc");
  });
});

describe("⌘[ and ⌘] between the project bot and its child chat", () => {
  const room = child("r", "Release");
  const bots = [base, room, child("d", "Docs")];
  it("⌘[ goes back to the project bot; ⌘] goes again to the chat you came from", () => {
    expect(roomStep("back", room, bots, {})).toBe("p1");
    expect(roomStep("back", base, bots, {})).toBeNull();
    const last = rememberRoom({}, room);
    expect(last).toEqual({ p1: "r" });
    expect(roomStep("forward", base, bots, last)).toBe("r");
    expect(roomStep("forward", base, bots, {})).toBeNull();
    expect(roomStep("forward", room, bots, last)).toBeNull();
  });
  it("forgets a chat that is gone, and a top bot is not remembered", () => {
    expect(roomStep("forward", base, [base], { p1: "r" })).toBeNull();
    const last = { p1: "r" };
    expect(rememberRoom(last, base)).toBe(last);
  });
});

describe("New while you were in X", () => {
  const P = { id: "p1", parent: null, lastId: "m2" };
  it("leaving a project bot for its child chat marks its newest line; leaving it elsewhere forgets", () => {
    const marks = leaveMark({}, P, child("r", "Release"));
    expect(marks).toEqual({ p1: { after: "m2", name: "Release" } });
    expect(leaveMark(marks, P, { ...base, id: "other", parent: null })).toEqual({});
    // Between sibling chats the mark stays.
    expect(leaveMark(marks, { id: "r", parent: "p1", lastId: "x" }, child("d", "Docs"))).toBe(marks);
  });
  it("draws the divider over the first line that came after, never over your own", () => {
    const lines = [{ id: "m1", role: "user" }, { id: "m2", role: "bot" }, { id: "m3", role: "user" }, { id: "m4", role: "bot" }];
    expect(newSinceMark({ after: "m2", name: "Release" }, lines)).toEqual({ messageID: "m4", text: "New while you were in Release" });
    expect(newSinceMark({ after: "m4", name: "Release" }, lines)).toBeNull();
    expect(newSinceMark({ after: "gone", name: "Release" }, lines)).toBeNull();
    expect(newSinceMark(undefined, lines)).toBeNull();
  });
});
