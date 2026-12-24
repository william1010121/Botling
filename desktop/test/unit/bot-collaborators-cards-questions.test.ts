import { describe, expect, it, vi } from "vitest";
import { BotCards, type CardsHost } from "../../src/core/bot/cards";
import type { BotContext } from "../../src/core/bot/context";
import { BotQuestions, type QuestionsHost } from "../../src/core/bot/questions";
import { BotRecords, type RecordsHost } from "../../src/core/bot/records";
import { parseReply } from "../../src/core/reply";
import type { ChatRecord } from "../../src/core/store/records";
import { fake, foreign } from "../helpers/typed-fakes";

const line = (id: string, text: string): ChatRecord => ({ id, role: "bot", text, date: 0 });

function context(over: Partial<BotContext> = {}): BotContext {
  return fake<BotContext>({
    options: fake<BotContext["options"]>({}),
    profile: fake<BotContext["profile"]>({ name: "Bot" }),
    engine: "claude",
    // An app message with no head of its own goes to the main head the user chose (e2ecaedd7: `resolvePrimary` over the owner).
    owner: foreign<BotContext["owner"]>({ headsSettings: { engines: ["claude"], answerWith: null }, group: { appPrimary: () => null } }),
    peers: [],
    sharesChat: false,
    ...over,
  });
}

describe("Cards, Records and Questions with collaborator hosts", () => {
  it("updates a card-only reply in place, preserving the original card timestamp", () => {
    const earlier = line("earlier", "Status");
    const reply = line("reply", "");
    const card = { id: "status", name: "clock", data: "{}", at: 1 };
    earlier.displays = [card];
    reply.displays = [{ ...card, at: 2, savedAt: 2, data: '{"count":1}' }];
    const host: CardsHost = {
      records: [earlier, reply], readOnly: false,
      changed: vi.fn(), remove: vi.fn(), updated: vi.fn(),
      messageView: (record) => ({ id: record.id, role: "bot", text: record.text, time: "2026-01-01T00:00:00.000Z" }),
    };

    expect(new BotCards(host, context()).updateCards(reply)).toBe(true);
    expect(earlier.displays).toEqual([{ ...card, data: '{"count":1}' }]);
    expect(reply.displays).toBeUndefined();
    expect(host.changed).toHaveBeenCalledExactlyOnceWith(earlier);
    expect(host.remove).not.toHaveBeenCalled();
  });

  it("runs a plugin's command only once the user has approved it", () => {
    let approved = false;
    const run = vi.fn(async () => {});
    const isApproved = vi.fn(() => approved);
    const commands = fake<NonNullable<BotContext["options"]["components"]>["commands"]>({
      isApproved, run,
      lastRan: () => null,
      runOf: () => null,
      state: () => ({ status: approved ? "done" as const : "approve" as const, data: null, error: null, ranAt: null }),
    });
    const options = fake<BotContext["options"]>({ components: fake<NonNullable<BotContext["options"]["components"]>>({ commands }) });
    const owner = foreign<BotContext["owner"]>({ profile: { folder: "/bot" } });
    const cards = new BotCards(fake<CardsHost>({ readOnly: false }), context({ options, owner, id: "b1" }));

    expect(cards.pluginCommand("k", "ls", { minIntervalMs: 0 })).toMatchObject({ started: false, approved: false });
    expect(run).not.toHaveBeenCalled();
    approved = true;
    expect(cards.pluginCommand("k", "ls", { minIntervalMs: 0 })).toMatchObject({ started: true, approved: true });
    expect(run).toHaveBeenCalledExactlyOnceWith("plugin/k/b1", "ls", "/bot", true);
    expect(isApproved).toHaveBeenCalledWith("ls", "/bot");
  });

  it("reads the current shutdown state when an app message is delivered", () => {
    const state = { shuttingDown: false };
    const host: RecordsHost = {
      get shuttingDown() { return state.shuttingDown; },
      questions: { refuseIfClosed() {} },
      emit: vi.fn(), updated: vi.fn(), deliverTo: vi.fn(() => ({ id: "turn", messageId: "reply" })),
    };
    const records = new BotRecords(host, context());
    expect(records.appMessage(" first ")).toBe("turn");
    state.shuttingDown = true;
    expect(records.appMessage("second")).toBeNull();
    expect(host.deliverTo).toHaveBeenCalledExactlyOnceWith("claude", "first", null, { origin: "app" });
  });

  it("records and sends one grouped answer, even if the same picks arrive twice", () => {
    const prompt = line("prompt", "Which database?");
    const parsed = parseReply('<choices question="Database?">\n- SQLite\n- Postgres\n</choices>');
    prompt.questions = parsed.questions;
    prompt.choices = parsed.choices ?? undefined;
    const host: QuestionsHost = {
      records: [prompt], head: null, problem: null, turn: null, shuttingDown: false, commandFolder: "/unused",
      appQuestions: new Map(), appAnswers: new Map(),
      workers: { hostFacts() { throw new Error("No worker in this question"); } },
      decisions: { resolveDecision: () => null },
      log: vi.fn(), add: vi.fn(), changed: vi.fn(), updated: vi.fn(), tellHead: vi.fn(),
      line: (id) => id === prompt.id ? prompt : null,
      send: vi.fn<QuestionsHost["send"]>(() => ({ messageId: "reply", turnId: "turn" })),
    };
    const questions = new BotQuestions(host, context());
    const picks = [{ options: [1] }];

    expect(questions.answerQuestions(prompt.id, picks, [])).toEqual({ accepted: true });
    expect(questions.answerQuestions(prompt.id, picks, [])).toEqual({ accepted: false });
    expect(prompt.picks).toEqual(picks);
    expect(host.changed).toHaveBeenCalledExactlyOnceWith(prompt);
    expect(host.send).toHaveBeenCalledExactlyOnceWith("1. Database?\n→ Postgres", { replyTo: prompt.id, files: [] });
  });
});
