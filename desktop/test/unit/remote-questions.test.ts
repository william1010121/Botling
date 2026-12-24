// Remote v1 (docs/remote-v1.md) and a card with several questions, from the reply the bot wrote to the message it gets
// back: a real Core makes the line (it also copies the first question's options into `choices`), the gateway reads and
// answers it, and the action goes into that Core. A line with `questions` is a question group whatever `choices` holds:
// every question reaches the phone, `chat.choose` is refused (it would skip all but the first), and a multiple-choice
// group is answered on the computer.
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MessageView, WaitingView } from "../../src/contract";
import { saveProjectRow } from "../../src/core/projects";
import { Core } from "../../src/core/server";
import { commandOf, type RemoteAction } from "../../src/remote/action";
import { patch } from "../../src/remote/delta";
import { DeviceStore, sha256hex } from "../../src/remote/devices";
import { RemoteGateway, type ActLimits, type DaemonOutcome } from "../../src/remote/gateway";
import { Journal } from "../../src/remote/journal";
import { PushFeed } from "../../src/remote/push";
import type { HostMessage, RemoteChat, RemoteLine, RemoteOlder } from "../../src/remote/wire";
import { tempDir, until } from "../helpers";
import { FakeDaemon, fakeBot, line as fakeLine } from "../remote-fakes";

const BOT = "98BDBF26-850C-4521-AEB4-CCF9073E8BD0";

const TWO = 'Two things first.\n<choices question="Which database?">\n* Postgres\n- SQLite\n</choices>\n<choices question="Which theme?">\n- Dark\n- Light\n</choices>';
const ONE = 'One thing first.\n<choices question="Which database?">\n- Postgres\n- SQLite\n</choices>';
const PLAIN = "Which way?\n<choices>\n- Fast\n- Slow\n</choices>";
const MULTI = 'Features.\n<choices question="Which features?" multiple="true">\n- Login\n- Export\n</choices>\n<choices question="Which theme?">\n- Dark\n- Light\n</choices>';

const closers: Array<() => unknown> = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

/** The botlingd the gateway talks to, over a real Core: its chat views, waiting list and commands. */
class CoreDaemon extends FakeDaemon {
  constructor(private readonly core: any) { super(); }
  private handle(command: object): Promise<any> { return this.core.handle(command, new AbortController().signal); }
  private async views(botId: string): Promise<MessageView[]> { return (await this.handle({ type: "chat.open", botId })).messages; }
  async refresh(): Promise<void> { this.chats.set(BOT, await this.views(BOT)); this.waiting_ = await this.handle({ type: "waiting.list" }) as WaitingView; }
  override async chat(botId: string) { await this.refresh(); return super.chat(botId); }
  override async lines(botId: string) { await this.refresh(); return super.lines(botId); }
  override async waiting() { await this.refresh(); return this.waiting_; }
  override async act(action: RemoteAction, stored: (slot: string) => void, _limits?: ActLimits): Promise<DaemonOutcome> {
    const { op, botId, ...args } = action;
    this.actions.push({ op, botId, args });
    stored(`slot-${this.actions.length}`);
    const result = await this.handle(commandOf(action));
    return result?.accepted === false ? { state: "failed", error: { code: "already_answered", message: "This question was already answered." } } : { state: "done" };
  }
}

function setup() {
  const data = tempDir("remote-questions");
  const folder = tempDir("remote-questions-project");
  mkdirSync(join(folder, ".bot"), { recursive: true });
  saveProjectRow(data, { id: BOT, name: "botling", folder, avatar: "triangle" });
  const core: any = new Core({ dataDir: data, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true,
    routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
  core.activated = true;
  closers.push(() => core.shutdown());
  const bot: any = core.bot(BOT);
  const send = vi.spyOn(bot, "send").mockImplementation(() => undefined as never);
  const dir = mkdtempSync(join(tmpdir(), "remote-questions-gw-"));
  const devices = new DeviceStore(dir);
  const offer = devices.createOffer({ bots: "*", project: null });
  const device = devices.completePairing(sha256hex(offer.secret), "phone", "t".repeat(43))!;
  const daemon = new CoreDaemon(core);
  daemon.bots_ = [fakeBot(BOT, "botling")];
  const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal: new Journal(dir), daemon });

  /** The bot replies with `text`, as `Bot` shows any reply of its own; the new line's id. */
  const reply = (text: string): string => { bot.showAppReply(text); return bot.lines().filter((l: { role: string }) => l.role === "bot").at(-1).id; };
  const call = async <T>(op: string, args: object): Promise<T> => {
    const answer = await gateway.call(device.id, op, args);
    if (!answer.ok) throw new Error(`${op}: ${answer.error.code} ${answer.error.message}`);
    return answer.result as T;
  };
  const read = async (id: string): Promise<RemoteLine> => (await call<RemoteChat>("chat.read", { botId: BOT })).lines.find((l) => l.id === id)!;
  const waiting = async (id: string) => (await call<{ waiting: Array<Record<string, unknown>> }>("bots.list", {})).waiting.find((item) => item.messageId === id)!;
  /** The words the bot got for the card. */
  const got = () => send.mock.calls.map((args) => args[0]);
  return { core, bot, daemon, gateway, device, reply, call, read, waiting, got };
}

const labels = (questions: RemoteLine["questions"]) => questions?.map((q) => [q.question, q.options.map((o) => o.label)]);
const BOTH = [["Which database?", ["Postgres", "SQLite"]], ["Which theme?", ["Dark", "Light"]]];

describe("remote v1: a card with several questions", () => {
  it("the core's own message carries both `choices` (the first question's) and `questions`", async () => {
    const t = setup();
    const id = t.reply(TWO);
    await t.daemon.refresh();
    const view = t.daemon.chats.get(BOT)!.find((m) => m.id === id)!;
    expect(view.choices?.map((c) => c.label)).toEqual(["Postgres", "SQLite"]);
    expect(view.questions?.length).toBe(2);
  });

  it("shows every question, and both picks reach the bot as given", async () => {
    const t = setup();
    const id = t.reply(TWO);
    const line = await t.read(id);
    expect(labels(line.questions)).toEqual(BOTH);
    expect(line).toMatchObject({ answerable: true, picked: null });
    expect(line.choices).toBeUndefined();
    expect(await t.call("chat.answer", { botId: BOT, messageId: id, picks: [1, 1], key: "both-picks-01" })).toMatchObject({ state: "done" });
    expect(t.got()).toEqual(["1. Which database?\n→ SQLite\n2. Which theme?\n→ Light"]);
    expect(await t.read(id)).toMatchObject({ answerable: false, picked: [1, 1] });
  });

  it("takes one pick and one answer in the user's own words", async () => {
    const t = setup();
    const id = t.reply(TWO);
    await t.call("chat.answer", { botId: BOT, messageId: id, picks: [0, { other: "follow the system" }], key: "own-words-01" });
    expect(t.got()).toEqual(["1. Which database?\n→ Postgres\n2. Which theme?\n→ follow the system"]);
    // The words are no option: that question shows none picked.
    expect((await t.read(id)).picked).toEqual([0, -1]);
  });

  it("refuses chat.choose on a group, saying why, and leaves every question open", async () => {
    const t = setup();
    const id = t.reply(TWO);
    const answer = await t.gateway.call(t.device.id, "chat.choose", { botId: BOT, messageId: id, index: 0, key: "old-page-0001" });
    expect(answer).toEqual({ ok: false, error: { code: "bad_request", message: "These questions are answered together; reload the page to answer all of them." } });
    // Words for the whole card are no answer to a group either.
    expect(await t.gateway.call(t.device.id, "chat.answer", { botId: BOT, messageId: id, text: "Postgres", key: "old-words-001" })).toMatchObject({ ok: false, error: { code: "not_answerable" } });
    expect(await t.gateway.call(t.device.id, "chat.answer", { botId: BOT, messageId: id, picks: [0], key: "short-picks-1" })).toMatchObject({ ok: false, error: { code: "bad_request" } });
    expect(t.daemon.actions).toEqual([]);
    expect(t.got()).toEqual([]);
    expect(await t.read(id)).toMatchObject({ answerable: true, picked: null });
  });

  it("shows a skipped question as not picked, and takes no second answer", async () => {
    const t = setup();
    const id = t.reply(TWO);
    // Skipped on the computer.
    await t.core.handle({ type: "chat.answer", botId: BOT, messageId: id, text: "", picks: [{ options: [1] }, { options: [], skipped: true }] }, new AbortController().signal);
    expect(await t.read(id)).toMatchObject({ answerable: false, picked: [1, -1] });
    for (const [op, args] of [["chat.choose", { index: 0 }], ["chat.answer", { picks: [0, 0] }]] as const) {
      expect(await t.gateway.call(t.device.id, op, { botId: BOT, messageId: id, key: `late-${op.slice(5)}-01`, ...args })).toMatchObject({ ok: false, error: { code: "already_answered" } });
    }
  });

  it("a single named question is a group of one", async () => {
    const t = setup();
    const id = t.reply(ONE);
    const line = await t.read(id);
    expect(labels(line.questions)).toEqual([BOTH[0]]);
    expect(line.choices).toBeUndefined();
    await t.call("chat.answer", { botId: BOT, messageId: id, picks: [1], key: "one-question1" });
    expect(t.got()).toEqual(["1. Which database?\n→ SQLite"]);
    expect((await t.read(id)).picked).toEqual([1]);
  });

  it("an ordinary choice stays an ordinary choice", async () => {
    const t = setup();
    const id = t.reply(PLAIN);
    const line = await t.read(id);
    expect(line).toMatchObject({ answerable: true, chosen: null, choices: [{ label: "Fast" }, { label: "Slow" }] });
    expect(line.questions).toBeUndefined();
    expect((await t.waiting(id)).choices).toMatchObject([{ label: "Fast" }, { label: "Slow" }]);
    expect(await t.call("chat.choose", { botId: BOT, messageId: id, index: 1, key: "plain-pick-01" })).toMatchObject({ state: "done" });
    expect(t.got()).toEqual(["Slow"]);
  });

  it("a group with a multiple-choice question is answered on the computer", async () => {
    const t = setup();
    const id = t.reply(MULTI);
    const line = await t.read(id);
    expect(line.elsewhere).toBe(true);
    expect(line.choices).toBeUndefined();
    expect(line.questions).toBeUndefined();
    expect(line.answerable).toBeUndefined();
    const item = await t.waiting(id);
    expect(item).toMatchObject({ answerable: false });
    expect(item.choices).toBeUndefined();
    let n = 0;
    for (const [op, args] of [["chat.choose", { index: 0 }], ["chat.answer", { picks: [0, 0] }], ["chat.answer", { text: "Login" }]] as const) {
      expect(await t.gateway.call(t.device.id, op, { botId: BOT, messageId: id, key: `multi-key-00${n++}`, ...args })).toMatchObject({ ok: false, error: { code: "not_answerable" } });
    }
    expect(t.daemon.actions).toEqual([]);
  });

  it("carries every question on the waiting list, and for a card further back in the chat", async () => {
    const t = setup();
    const id = t.reply(TWO);
    for (let i = 0; i < 100; i++) t.reply(`Later words ${i}.`);
    const item = await t.waiting(id);
    expect(item).toMatchObject({ answerable: true });
    expect(labels(item.questions as RemoteLine["questions"])).toEqual(BOTH);
    expect(item.choices).toBeUndefined();
    // Read further back, it is for reading only, with every question still on it.
    const newest = (await t.call<RemoteChat>("chat.read", { botId: BOT })).lines;
    expect(newest.some((l) => l.id === id)).toBe(false);
    const older = await t.call<RemoteOlder>("chat.older", { botId: BOT, before: newest[0]!.id, limit: 80 });
    const back = older.lines.find((l) => l.id === id)!;
    expect(back).toMatchObject({ answerable: false, elsewhere: true });
    expect(labels(back.questions)).toEqual(BOTH);
    expect(back.choices).toBeUndefined();
    // Answered from the waiting list's card.
    await t.call("chat.answer", { botId: BOT, messageId: id, picks: [0, 1], key: "from-list-001" });
    expect(t.got()).toEqual(["1. Which database?\n→ Postgres\n2. Which theme?\n→ Light"]);
  });

  it("pushes the line a normal read gives", async () => {
    const t = setup();
    const id = t.reply(TWO);
    const sent: HostMessage[] = [];
    const feed = new PushFeed(t.gateway, { device: () => t.device.id, send: (_peer, message) => { sent.push(message); return true; }, waiting: () => false }, { gatherMs: 1, chatGapMs: 1, listEveryMs: 60_000, chatEveryMs: 60_000 });
    closers.push(() => feed.stop());
    feed.follow("peer", { t: "follow", part: "chat", f: 1, botId: BOT, lines: [] });
    await until(() => sent.length > 0, { what: "push" });
    const pushed = patch<RemoteLine>([], (sent[0] as unknown as { lines: RemoteLine[] }).lines)!.find((l) => l.id === id)!;
    const { h: _hash, ...line } = pushed as RemoteLine & { h?: string };
    expect(line).toEqual(await t.read(id));
    expect(labels(line.questions)).toEqual(BOTH);
    expect(line.choices).toBeUndefined();
  });

  it("a card closed by a pick alone (no picks kept) takes no answer", async () => {
    const t = setup();
    const id = t.reply(TWO);
    await t.daemon.refresh();
    // As the core shows a card settled by another chat's pick: `chosen`, no `picks`.
    const view = { ...t.daemon.chats.get(BOT)!.find((m) => m.id === id)!, chosen: 0 };
    const fake = new FakeDaemon();
    fake.chats.set(BOT, [view, fakeLine("z", "after")]);
    fake.bots_ = [fakeBot(BOT, "botling")];
    Object.assign(t.daemon, { chat: fake.chat.bind(fake) });
    expect(await t.read(id)).toMatchObject({ answerable: false });
    expect(await t.gateway.call(t.device.id, "chat.answer", { botId: BOT, messageId: id, picks: [0, 0], key: "settled-key-01" })).toMatchObject({ ok: false, error: { code: "already_answered" } });
  });
});
