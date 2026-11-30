// BotRecords, BotCards and BotQuestions each take a narrow host interface (core/bot/hosts.ts), not the whole `Bot`.
// Each test builds the collaborator over a small typed fake host and exercises one behavior: proof the interface is enough.
// The second constructor argument, the shared BotContext, is a stand-in with only the members the behavior reads.
import { describe, expect, it } from "vitest";
import { ContractError, type Event, type MessageView } from "../../src/contract";
import { Conductor, readHeads } from "../../src/core/heads";
import { BotContext } from "../../src/core/bot/context";
import { BotCards } from "../../src/core/bot/cards";
import { BotQuestions } from "../../src/core/bot/questions";
import { BotRecords } from "../../src/core/bot/records";
import type { CardsHost, QuestionsHost, RecordsHost } from "../../src/core/bot/hosts";
import type { ChatRecord } from "../../src/core/store/records";

/** A BotContext with only the given members (own properties shadow the real getters, which would reach a `Bot`). */
function ctxWith(parts: Record<string, unknown>): BotContext {
  return Object.create(BotContext.prototype, Object.fromEntries(Object.entries(parts).map(([key, value]) => [key, { value }])));
}

const line = (over: Partial<ChatRecord> = {}): ChatRecord => ({ id: "m1", role: "bot", text: "Which one?", date: 0, ...over });

describe("BotRecords over a RecordsHost", () => {
  function records(over: Partial<RecordsHost> = {}) {
    const delivered: { head: string; words: string; userId: string | null; origin: string | undefined }[] = [];
    const host: RecordsHost = {
      shuttingDown: false,
      delivery: { lineMediaStore: "/nowhere" },
      questions: { refuseIfClosed() {} },
      emit() {},
      updated() {},
      deliverTo(head, words, userId, extra) {
        delivered.push({ head, words, userId, origin: extra?.origin });
        return { id: "turn-1", messageId: "reply-1" };
      },
      ...over,
    };
    return { book: new BotRecords(host, ctxWith({ options: {}, engine: "claude", profile: { name: "Bot" } })), delivered };
  }

  it("appMessage hands the words to the host as the app's own turn and returns its id", () => {
    const { book, delivered } = records();
    expect(book.appMessage("  wake up  ")).toBe("turn-1");
    expect(delivered).toEqual([{ head: "claude", words: "wake up", userId: null, origin: "app" }]);
    expect(book.appMessage("   ")).toBeNull();
    expect(delivered).toHaveLength(1);
  });

  it("appMessage delivers nothing once the host is shutting down", () => {
    const { book, delivered } = records({ shuttingDown: true });
    expect(book.appMessage("late")).toBeNull();
    expect(delivered).toEqual([]);
  });
});

describe("BotCards over a CardsHost", () => {
  it("cardChanged re-sends the line a card report belongs to, drawn by the host", () => {
    const record = line({ id: "line-7" });
    const view: MessageView = { id: "line-7", role: "bot", text: "Which one?", time: "2026-01-01T00:00:00.000Z" };
    const seen: string[] = [];
    const emitted: Event[] = [];
    const host: CardsHost = {
      records: [line({ id: "other" }), record], readOnly: false,
      changed() {}, remove() {}, updated() {},
      messageView(r) { seen.push(r.id); return view; },
    };
    const cards = new BotCards(host, ctxWith({ options: {}, id: "bot-1", emit: (event: Event) => emitted.push(event) }));
    cards.cardChanged("line-7:card-2/clock");
    expect(seen).toEqual(["line-7"]);
    expect(emitted).toEqual([{ type: "message.updated", botId: "bot-1", message: view }]);
    // A pin belongs to botling.board: nothing is re-sent.
    cards.cardChanged("pin/abc");
    expect(emitted).toHaveLength(1);
  });
});

describe("BotQuestions over a QuestionsHost", () => {
  function questions(over: Partial<QuestionsHost> = {}, records: ChatRecord[] = []) {
    const sent: { text: string; replyTo: string | undefined }[] = [];
    const changed: string[] = [];
    const host: QuestionsHost = {
      records, head: null, problem: null, turn: null, shuttingDown: false,
      conductor: new Conductor(readHeads(undefined, "claude")), commandFolder: "/work",
      appQuestions: new Map(), appAnswers: new Map(), cardPicks: new Map(),
      workers: { hostFacts() { throw new Error("not needed here"); } },
      decisions: { resolveDecision: () => null },
      guests: { forgetPicks() {} },
      log() {}, add() {}, updated() {}, conduct() {}, tellHead() {},
      changed(record) { changed.push(record.id); },
      line: (id) => records.find((record) => record.id === id) ?? null,
      send(text, opts) { sent.push({ text, replyTo: opts?.replyTo }); return { messageId: "m2", turnId: "t2" }; },
      ...over,
    };
    const book = new BotQuestions(host, ctxWith({ options: { approvalTimeoutMs: 1000 }, peers: [], profile: { name: "Bot" }, engine: "claude", sharesChat: false, singleActionApprovals: false }));
    return { book, sent, changed };
  }

  it("choose on a bot's own question marks the pick and sends its label back as a reply", () => {
    const record = line({ choices: [{ label: "Yes", recommended: true }, { label: "No", recommended: false }] });
    const { book, sent, changed } = questions({}, [record]);
    expect(book.choose("m1", 1)).toEqual({ accepted: true });
    expect(record.chosen).toBe(1);
    expect(changed).toEqual(["m1"]);
    expect(sent).toEqual([{ text: "No", replyTo: "m1" }]);
  });

  it("choose refuses while the host has a problem, before it marks anything", () => {
    const record = line({ choices: [{ label: "Yes", recommended: true }] });
    const { book, sent } = questions({ problem: "its chat file cannot be read" }, [record]);
    expect(() => book.choose("m1", 0)).toThrow(ContractError);
    expect(record.chosen).toBeUndefined();
    expect(sent).toEqual([]);
  });

  it("refuseIfClosed says the core is shutting down", () => {
    const { book } = questions({ shuttingDown: true });
    expect(() => book.refuseIfClosed()).toThrow("The core is shutting down.");
  });
});
