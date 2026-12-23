// BotGuests and BotProgress each take a narrow host interface (GuestsHost in bot/guests.ts, ProgressHost in
// bot/progress.ts), not the whole `Bot` (card CB2). Each test builds the collaborator over a small typed fake host and
// exercises one behavior: proof the interface is enough. The second constructor argument, the shared BotContext, is a
// stand-in with only the members the behavior reads.
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReplyText } from "../../src/core/agent/stream";
import { API_RETRY_NOTE } from "../../src/core/api-retry";
import { BotContext } from "../../src/core/bot/context";
import { BotGuests, type GuestsHost } from "../../src/core/bot/guests";
import { BotProgress, type ProgressHost } from "../../src/core/bot/progress";
import type { Turn } from "../../src/core/bot/types";
import { WARM_WINDOW_MS } from "../../src/core/network-resume";
import type { ChatRecord } from "../../src/core/store/records";
import type { Event } from "../../src/contract";
import { fake } from "../helpers/typed-fakes";

type Status = Awaited<Turn["done"]>;

/** A BotContext with only the given members (own properties shadow the real getters, which would reach a `Bot`). */
function ctxWith(parts: Record<string, unknown>): BotContext {
  return Object.create(BotContext.prototype, Object.fromEntries(Object.entries(parts).map(([key, value]) => [key, { value }])));
}

/** A turn with the fields the collaborators read: it starts open, and `resolve` ends `done`. */
function turnOf(over: Partial<Turn> = {}): Turn {
  let resolve!: (status: Status) => void;
  const done = new Promise<Status>((r) => { resolve = r; });
  return fake<Turn>({ id: "t1", messageId: "m1", open: true, sent: false, steps: [], reply: new ReplyText(), done, resolve, ...over });
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("BotGuests over a GuestsHost", () => {
  function guests(over: Partial<GuestsHost> = {}, ctx: Record<string, unknown> = {}) {
    const added: ChatRecord[] = [];
    const calls: string[] = [];
    const emitted: Event[] = [];
    const records: ChatRecord[] = [];
    const approvals = new Map<string, unknown>();
    const host: GuestsHost = {
      records, problem: null, shuttingDown: false, tidying: false, session: { sessionId: "s-1" },
      turn: null, deferred: null, queue: [], claimHold: null,
      turns: { close() { calls.push("close"); }, ignoreNext() { calls.push("ignoreNext"); } },
      newTurn: () => turnOf(),
      begin() { calls.push("begin"); },
      next() { calls.push("next"); },
      denialAsks: new Map(), approvals,
      questions: { refuseIfClosed() { calls.push("refuseIfClosed"); } },
      add(record) { added.push(record); records.push(record); },
      changed(record) { calls.push(`changed:${record.id}`); },
      persist() { calls.push("persist"); },
      messageView: (record) => ({ id: record.id, role: "notice", text: record.text, time: "2026-01-01T00:00:00.000Z" }),
      bumpUnread() { calls.push("bumpUnread"); },
      updated() { calls.push("updated"); },
      subagentRowBook: { rowsChanged() { calls.push("rowsChanged"); } },
      ...over,
    };
    const book = new BotGuests(host, ctxWith({ options: {}, engine: "claude", id: "bot-1", peers: [], members: [], profile: { name: "Bot" }, log() {},
      owner: { headsSettings: { engines: ["claude"], answerWith: null }, group: { appPrimary: () => null } }, emit: (event: Event) => emitted.push(event), ...ctx }));
    return { book, approvals, added, calls, emitted };
  }

  it("post puts the line in the chat and counts it unread, unless the caller says it was read", () => {
    const { book, added, calls } = guests();
    const line: ChatRecord = { id: "l1", role: "notice", text: "A guest said hi", date: 0 };
    book.post(line);
    book.post({ ...line, id: "l2" }, { unread: false });
    expect(added.map((record) => record.id)).toEqual(["l1", "l2"]);
    expect(calls.filter((call) => call === "bumpUnread")).toHaveLength(1);
  });

  it("takesGuest is false while the host has a queued turn or is shutting down", () => {
    expect(guests().book.takesGuest).toBe(true);
    expect(guests({ queue: [turnOf()] }).book.takesGuest).toBe(false);
    expect(guests({ shuttingDown: true }).book.takesGuest).toBe(false);
  });

  it("an app question closes with the pick it was settled on, and a second settle changes nothing", () => {
    const { book, added, calls } = guests();
    const id = book.appNotice("Install it?", [{ label: "Yes" }, { label: "No" }], () => {});
    expect(added[0]).toMatchObject({ id, role: "notice", appQuestion: true, choices: [{ label: "Yes", recommended: false }, { label: "No", recommended: false }] });
    expect(book.appQuestions.has(id)).toBe(true);
    book.settleAppQuestion(id, { chosen: 1 });
    expect(added[0]!.chosen).toBe(1);
    expect(book.appQuestions.has(id)).toBe(false);
    expect(calls.filter((call) => call === `changed:${id}`)).toHaveLength(1);
    book.settleAppQuestion(id, { chosen: 0 });
    expect(added[0]!.chosen).toBe(1);
    expect(calls.filter((call) => call === `changed:${id}`)).toHaveLength(1);
  });

  it("ignoreQuestion marks the question ignored, persists, announces it, and refuses a question the host has an approval for", () => {
    const { book, added, calls, emitted, approvals } = guests();
    const id = book.appNotice("Install it?", [{ label: "Yes" }], () => {});
    expect(book.ignoreQuestion("nothing", "2026-01-01T00:00:00.000Z")).toEqual({ accepted: false });
    expect(book.ignoreQuestion(id, "2026-01-01T00:00:00.000Z")).toEqual({ accepted: true });
    expect(added[0]!.ignoredAt).toBe("2026-01-01T00:00:00.000Z");
    expect(book.appQuestions.has(id)).toBe(false);
    expect(calls).toContain("persist");
    expect(emitted).toMatchObject([{ type: "message.updated", botId: "bot-1", message: { id } }]);
    // Every ask refuses first when the bot is closed.
    expect(calls.filter((call) => call === "refuseIfClosed")).toHaveLength(2);
    const second = book.appNotice("And this?", [{ label: "Yes" }], () => {});
    approvals.set(second, {});
    expect(book.ignoreQuestion(second)).toEqual({ accepted: false });
  });

  describe("groupTurn", () => {
    it("says busy once the wait is over while the host has a turn under way", async () => {
      const { book } = guests({ turn: turnOf() });
      expect(await book.groupTurn("hello", 0, 1000)).toEqual({ kind: "busy" });
    });

    it("fails with the profile's problem before it starts a turn", async () => {
      const { book, calls } = guests({ problem: "Not signed in." });
      expect(await book.groupTurn("hello", 0, 1000)).toEqual({ kind: "failed", why: "Not signed in." });
      expect(calls).not.toContain("begin");
    });

    it("returns the reply the turn gives and tells the host to go on", async () => {
      const made: Turn[] = [];
      const { book, calls } = guests({
        newTurn: () => { made.push(turnOf()); return made[0]!; },
        begin() { calls.push("begin"); made[0]!.onReply?.("pong"); },
      });
      const answer = await book.groupTurn("ping", 0, 1000);
      expect(answer).toEqual({ kind: "reply", text: "pong", steps: [], engine: "claude" });
      expect(made[0]).toMatchObject({ guest: true });
      expect(calls).toEqual(["begin", "next"]);
      expect(book.guestTurn).toBe(false);
    });

    it("gives up when no answer comes in time: the turn is closed and resolved stopped", async () => {
      vi.useFakeTimers();
      const made: Turn[] = [];
      const { book, calls } = guests({ newTurn: () => { made.push(turnOf()); return made[0]!; } });
      const pending = book.groupTurn("ping", 0, 50);
      await vi.advanceTimersByTimeAsync(50);
      expect(await pending).toEqual({ kind: "failed", why: "No answer in time." });
      expect(made[0]!.open).toBe(false);
      await expect(made[0]!.done).resolves.toBe("stopped");
      expect(calls).toEqual(["begin", "next"]);
    });
  });
});

describe("BotProgress over a ProgressHost", () => {
  function progress(over: Partial<ProgressHost> = {}, ctx: Record<string, unknown> = {}) {
    const added: ChatRecord[] = [];
    const calls: string[] = [];
    const delivered: { words: string; origin: string | undefined; briefed: string[] | undefined }[] = [];
    const finished: { turn: Turn; status: string }[] = [];
    const saved: { sessionId: string }[] = [];
    const state = { shuttingDown: false };
    const host: ProgressHost = {
      head: null, session: { sessionId: "s-1", started: true }, turn: null, get shuttingDown() { return state.shuttingDown; }, problem: null, tidying: false,
      approvals: new Map(),
      headRun: { sessionResumed(session) { calls.push(`sessionResumed:${session.sessionId}`); } },
      decisions: { withSavedMemory: (prompt) => ({ words: `memory+${prompt}`, briefed: ["l1"] }) },
      clearIdle() { calls.push("clearIdle"); },
      checkSettingsHold() { calls.push("checkSettingsHold"); },
      add(record) { added.push(record); },
      bumpUnread() { calls.push("bumpUnread"); },
      updated() { calls.push("updated"); },
      deliverTo(_head, words, _user, extra) { delivered.push({ words, origin: extra?.origin, briefed: extra?.briefed }); return {}; },
      finishTurn(turn, status) { finished.push({ turn, status }); },
      ...over,
    };
    const book = new BotProgress(host, ctxWith({
      peers: [], subagents: { get: () => undefined, running: [] }, store: { saveHead: (state: { sessionId: string }) => saved.push(state) },
      engine: "claude", profile: { name: "Bot" }, log() {}, ...ctx,
    }));
    return { book, state, added, calls, delivered, finished, saved };
  }

  it("recordOutage merges what it is told and tells the host to settle and redraw", () => {
    const { book, calls } = progress();
    book.recordOutage({ subagents: ["a"] });
    book.recordOutage({ turnFailed: true, subagents: ["a", "b"], lostSession: { sessionId: "old", started: true } });
    expect(book.outage).toMatchObject({ turnFailed: true, subagents: ["a", "b"], lostSession: { sessionId: "old", started: true } });
    expect(book.outageBlocksStall()).toBe(true);
    expect(calls).toEqual(["clearIdle", "updated", "clearIdle", "updated"]);
  });

  it("within the warm window a lost session is resumed with its memory, and the divider is posted", async () => {
    const { book, added, delivered, saved, calls } = progress();
    book.recordOutage({ lostSession: { sessionId: "old", started: true } });
    book.networkRestored(Date.now() + 1000);
    expect(book.outage).toBeNull();
    expect(added.map((record) => record.role)).toEqual(["divider"]);
    expect(calls).toContain("sessionResumed:old");
    expect(saved).toEqual([{ sessionId: "s-1", started: true }]);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ origin: "app", briefed: ["l1"] });
    expect(delivered[0]!.words.startsWith("memory+")).toBe(true);
    await Promise.resolve();
    expect(calls).toContain("checkSettingsHold");
  });

  it("after the warm window the note goes to the engine as a plain app turn, with no session resumed", () => {
    const { book, delivered, calls } = progress();
    book.recordOutage({ lostSession: { sessionId: "old", started: true } });
    book.networkRestored(Date.now() + WARM_WINDOW_MS + 60_000);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ origin: "app", briefed: undefined });
    expect(calls.some((call) => call.startsWith("sessionResumed"))).toBe(false);
  });

  it("a worker's report that was cut off stays marked in the turn that carries on: network back, or API retry", async () => {
    vi.useFakeTimers();
    vi.stubEnv("BOTLING_API_RETRY_MS", "10");
    const marks: unknown[] = [];
    const { book } = progress({ deliverTo(_head, _words, _user, extra) { marks.push(extra?.report); return {}; } });
    for (const [report, after] of [[true, 1000], [true, WARM_WINDOW_MS + 60_000], [undefined, 1000]] as const) {
      book.recordOutage({ turnFailed: true, report, lostSession: { sessionId: "old", started: true } });
      book.recordOutage({ subagents: [] });
      book.networkRestored(Date.now() + after);
    }
    expect(marks).toEqual([true, true, undefined]);
    for (const report of [true, undefined] as const) {
      book.apiRetriesReset();
      expect(book.retryApiLater(turnOf({ report }))).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(marks.slice(3)).toEqual([true, undefined]);
  });

  it("retryApiLater ends the turn stopped, delivers the carry-on note after the wait with the call-in relay, and gives up when no try is left", async () => {
    vi.useFakeTimers();
    vi.stubEnv("BOTLING_API_RETRY_MS", "10");
    const relay = fake<NonNullable<Turn["relayTo"]>>({ news: "report" });
    const next: Partial<Turn> = {};
    const delivered2: { words: string; origin: string | undefined }[] = [];
    const { book, finished } = progress({ deliverTo(_head, words, _user, extra) { delivered2.push({ words, origin: extra?.origin }); return next; } });
    const first = turnOf({ relayTo: relay });
    expect(book.retryApiLater(first)).toBe(true);
    expect(finished).toEqual([{ turn: first, status: "stopped" }]);
    expect(first.relayTo).toBeUndefined();
    expect(delivered2).toEqual([]);
    await vi.advanceTimersByTimeAsync(10);
    expect(delivered2).toEqual([{ words: API_RETRY_NOTE, origin: "app" }]);
    expect(next.relayTo).toBe(relay);
    // One delay was configured: the next error is not tried again; a guest's turn never is.
    expect(book.retryApiLater(turnOf())).toBe(false);
    book.apiRetriesReset();
    expect(book.retryApiLater(turnOf({ guest: true }))).toBe(false);
  });

  it("a retry that comes due after the host began shutting down delivers nothing", async () => {
    vi.useFakeTimers();
    vi.stubEnv("BOTLING_API_RETRY_MS", "10");
    const { book, state, delivered } = progress();
    expect(book.retryApiLater(turnOf())).toBe(true);
    state.shuttingDown = true;
    await vi.advanceTimersByTimeAsync(10);
    expect(delivered).toEqual([]);
  });

  it("checkStall reminds once per quiet spell while the head runs a turn that shows no step", () => {
    const { book, added, calls } = progress({ head: { running: true }, turn: turnOf() });
    book.noteProgress();
    const later = Date.now() + 10 * 60_000;
    expect(book.checkStall(later, 0)).toEqual([]);
    expect(book.checkStall(later, 60_000)).toEqual(["Bot 已經 1 分鐘沒有新的步驟了。"]);
    expect(added).toHaveLength(1);
    expect(calls).toContain("bumpUnread");
    expect(book.checkStall(later, 60_000)).toEqual([]);
    expect(added).toHaveLength(1);
  });
});
