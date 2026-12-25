// What the phone screens added to remote v1's gateway (docs/remote-v1.md): `turn.stop` stops only the named reply of a
// bot in scope, only while it is the one running, once per key; `chat.answer` with the user's own words goes through the
// question's once-per-line lock and never answers an approval; an idle bot's row carries its last sentence, read only
// for bots in scope, again only once something newer was said, and first to go when the list overflows a frame.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { actionOf, actionPrint, commandOf, type RemoteAction } from "../../src/remote/action";
import { finalOf } from "../../src/remote/daemon-port";
import { DeviceStore, sha256hex, type DeviceScope } from "../../src/remote/devices";
import { lastSentence, RemoteGateway, type CallResult } from "../../src/remote/gateway";
import { Journal } from "../../src/remote/journal";
import { MAX_D_BYTES, REMOTE_OPS, type ActionReceipt, type RemoteBotList, type RemoteChat } from "../../src/remote/wire";
import { FakeDaemon, fakeBot, line } from "../remote-fakes";

const option = (label: string) => ({ label, detail: null, recommended: false, action: null });

function setup(scope: DeviceScope = { bots: "*", project: null }) {
  // The gateway's clock: still until `tick`.
  let clock = Date.parse("2026-12-22T12:00:00.000Z");
  const tick = (ms = 10_000) => { clock += ms; };
  const dir = mkdtempSync(join(tmpdir(), "remote-phone-"));
  const devices = new DeviceStore(dir);
  const offer = devices.createOffer(scope);
  const device = devices.completePairing(sha256hex(offer.secret), "phone", "t".repeat(43))!;
  const daemon = new FakeDaemon();
  daemon.bots_ = [fakeBot("B1", "alpha"), fakeBot("B2", "beta", { folder: "/other/beta" })];
  daemon.chats.set("B1", [
    line("q1", "Which way?", { choices: [option("Fast"), option("Slow")], chosen: null }),
    line("a1", "Run tool?", { choices: [{ ...option("Allow"), action: "allowOnce" }], approval: { tool: "Bash", expires: null } }),
    line("g1", "Two things", { questions: [{ question: "Colour?", multiple: false, options: [option("Red")] }, { question: "Size?", multiple: false, options: [option("S")] }] }),
  ]);
  const journal = new Journal(dir);
  const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal, daemon, now: () => clock });
  const call = (op: string, args: Record<string, unknown>) => gateway.call(device.id, op, args);
  return { dir, devices, device, daemon, journal, gateway, call, tick };
}

const value = <T>(answer: CallResult): T => {
  if (!answer.ok) throw new Error(`call failed: ${answer.error.code} ${answer.error.message}`);
  return answer.result as T;
};
const turn = (turnId: string) => ({ turnId, messageId: `reply-${turnId}`, startedAt: 0 }) as never;

describe("remote turn.stop", () => {
  it("stops the named reply while it runs, once per key", async () => {
    const { call, daemon } = setup();
    daemon.running_.set("B1", turn("T1"));
    expect(REMOTE_OPS).toContain("turn.stop");
    const [first, second] = await Promise.all([
      call("turn.stop", { botId: "B1", turnId: "T1", key: "stop-key-001" }),
      call("turn.stop", { botId: "B1", turnId: "T1", key: "stop-key-001" }),
    ]);
    expect(value<ActionReceipt>(first).state).toBe("done");
    expect(value<ActionReceipt>(second).state).toBe("done");
    expect(value<ActionReceipt>(await call("turn.stop", { botId: "B1", turnId: "T1", key: "stop-key-001" })).state).toBe("done");
    expect(daemon.actions).toEqual([{ op: "turn.stop", botId: "B1", args: { turnId: "T1" } }]);
  });

  it("never stops a newer reply: a tap for an ended turn is `finished`, for good", async () => {
    const { call, daemon } = setup();
    daemon.running_.set("B1", turn("T2"));
    const refused = { ok: false, error: { code: "finished" } };
    expect(await call("turn.stop", { botId: "B1", turnId: "T1", key: "stop-old-001" })).toMatchObject(refused);
    daemon.running_.delete("B1");
    expect(await call("turn.stop", { botId: "B1", turnId: "T2", key: "stop-late-01" })).toMatchObject(refused);
    // The refusal is that key's outcome even if the chat later shows that turn id again.
    daemon.running_.set("B1", turn("T1"));
    expect(value<ActionReceipt>(await call("turn.stop", { botId: "B1", turnId: "T1", key: "stop-old-001" }))).toMatchObject({ state: "failed", error: { code: "finished" } });
    expect(daemon.actions).toEqual([]);
  });

  it("refuses a bot out of scope, a revoked device and a call without a turn", async () => {
    const { call, daemon, devices, device } = setup({ bots: ["B1"], project: null });
    daemon.running_.set("B1", turn("T1"));
    daemon.running_.set("B2", turn("T1"));
    expect(await call("turn.stop", { botId: "B2", turnId: "T1", key: "stop-scope-1" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(await call("turn.stop", { botId: "B1", key: "stop-bare-01" })).toMatchObject({ ok: false, error: { code: "bad_request" } });
    devices.revoke(device.id);
    expect(await call("turn.stop", { botId: "B1", turnId: "T1", key: "stop-gone-01" })).toMatchObject({ ok: false, error: { code: "revoked" } });
    expect(daemon.actions).toEqual([]);
  });

  it("says when the running reply began", async () => {
    const { call, daemon } = setup();
    daemon.chats.get("B1")!.push(line("reply-T1", "Working", { time: "2026-12-22T01:02:03.000Z", state: "streaming" }));
    daemon.running_.set("B1", turn("T1"));
    expect(value<RemoteChat>(await call("chat.read", { botId: "B1" })).running).toMatchObject({ turnId: "T1", since: "2026-12-22T01:02:03.000Z" });
  });
});

describe("remote chat.answer with words", () => {
  it("records words as the question's answer and locks the line against any other key", async () => {
    const { call, daemon } = setup();
    const both = await Promise.all([
      call("chat.answer", { botId: "B1", messageId: "q1", text: "Neither, wait", key: "words-key-a1" }),
      call("chat.choose", { botId: "B1", messageId: "q1", index: 0, key: "words-key-b1" }),
    ]);
    expect(both.filter((answer) => answer.ok)).toHaveLength(1);
    expect(daemon.actions).toHaveLength(1);
    expect(await call("chat.answer", { botId: "B1", messageId: "q1", text: "again", key: "words-key-c1" })).toMatchObject({ ok: false, error: { code: "already_answered" } });
  });

  it("sends the user's own words for one question of a group", async () => {
    const { call, daemon } = setup();
    expect(value<ActionReceipt>(await call("chat.answer", { botId: "B1", messageId: "g1", picks: [0, { other: " XXL " }], key: "other-key-01" })).state).toBe("done");
    expect(daemon.actions).toEqual([{ op: "chat.answer", botId: "B1", args: { messageId: "g1", picks: [[0], []], others: [null, "XXL"] } }]);
  });

  it("never answers an approval with words, and takes exactly one of picks or words", async () => {
    const { call, daemon } = setup();
    expect(await call("chat.answer", { botId: "B1", messageId: "a1", text: "yes", key: "words-appr-1" })).toMatchObject({ ok: false, error: { code: "not_answerable" } });
    expect(await call("chat.answer", { botId: "B1", messageId: "g1", text: "x", key: "words-grp-01" })).toMatchObject({ ok: false, error: { code: "not_answerable" } });
    for (const args of [{}, { text: "x", picks: [0, 0] }, { text: "  " }, { text: "x".repeat(8_001) }, { picks: [0, { other: "x".repeat(1_001) }] }]) {
      expect(await call("chat.answer", { botId: "B1", messageId: "q1", key: "words-bad-01", ...args })).toMatchObject({ ok: false, error: { code: "bad_request" } });
    }
    expect(daemon.actions).toEqual([]);
  });

  it("refuses words on each kind of card that a button or the computer answers", async () => {
    const { call, daemon } = setup();
    daemon.chats.get("B1")!.push(
      line("a2", "Run tool?", { choices: [option("Yes")], approval: { tool: "Bash", expires: null } }),
      line("a3", "Allow it?", { choices: [{ ...option("Allow"), action: "allowOnce" }] }),
      line("c1", "Done already", { choices: [option("Yes")], chosen: 0 }),
    );
    for (const [messageId, code] of [["a2", "not_answerable"], ["a3", "not_answerable"], ["c1", "already_answered"]]) {
      expect(await call("chat.answer", { botId: "B1", messageId, text: "yes", key: `words-card-${messageId}` })).toMatchObject({ ok: false, error: { code } });
    }
    expect(daemon.actions).toEqual([]);
  });

  it("prints what goes out, the same after the command is read back", () => {
    const actions: RemoteAction[] = [
      { op: "turn.stop", botId: "B1", turnId: "T1" }, { op: "turn.stop", botId: "B1", turnId: "T2" },
      { op: "chat.answer", botId: "B1", messageId: "g1", picks: [[0], []], others: [null, "XL"] },
      { op: "chat.answer", botId: "B1", messageId: "g1", picks: [[0], []], others: [null, "XS"] },
      { op: "chat.answer", botId: "B1", messageId: "q1", text: "mine" }, { op: "chat.answer", botId: "B1", messageId: "q1", text: "yours" },
    ];
    expect(new Set(actions.map(actionPrint)).size).toBe(actions.length);
    for (const action of actions) expect(actionPrint(actionOf(commandOf(action))!)).toBe(actionPrint(action));
  });
});

describe("remote outcomes from botlingd", () => {
  const item = (cmd: object, outcome: object) => ({ cmd, outcome }) as never;

  it("fails an answer the core did not take, so the words are not lost", () => {
    const outcome = { kind: "applied", result: { accepted: false } };
    for (const answer of [{ text: "mine" }, { text: "", picks: [{ options: [], other: "mine" }] }]) {
      expect(finalOf(item({ type: "chat.answer", botId: "B1", messageId: "q1", ...answer }, outcome))).toMatchObject({ state: "failed", error: { code: "already_answered" } });
    }
  });

  it("calls a stop refused for an ended turn `finished`", () => {
    expect(finalOf(item({ type: "turn.stop", botId: "B1", turnId: "T1" }, { kind: "refused", reason: "changed" }))).toMatchObject({ state: "failed", error: { code: "finished" } });
    expect(finalOf(item({ type: "turn.stop", botId: "B1", turnId: "T1" }, { kind: "refused", reason: "denied" }))).toMatchObject({ state: "failed", error: { code: "forbidden" } });
  });

  it("says a skipped pick was not answered in time and will not be sent again", () => {
    const choose = { type: "chat.choose", botId: "B1", messageId: "q1", index: 0 };
    expect(finalOf(item(choose, { kind: "skipped" }))).toEqual({
      state: "failed",
      error: { code: "unavailable", message: "Botling did not answer in time; it will not be sent again. See the card in the chat." },
    });
  });

  it("cuts a long refusal reason to 400 characters", () => {
    const detail = "a".repeat(400) + "b".repeat(100);
    const outcome = { kind: "refused", reason: "denied", detail };
    expect(finalOf(item({ type: "chat.send", botId: "B1", text: "hi" }, outcome))).toEqual({ state: "failed", error: { code: "forbidden", message: "a".repeat(400) } });
  });
});

describe("remote bots.list last sentence", () => {
  const AT = "2026-12-22T00:00:00.000Z";

  it("takes the last sentence as plain words, at most 80 characters", () => {
    expect(lastSentence("## Done\n\nI fixed `a.ts`. **All tests pass.**")).toBe("All tests pass.");
    expect(lastSentence("好了。要不要我再看一次？\n```\ncode\n```")).toBe("要不要我再看一次？");
    expect(lastSentence("```\nonly code\n```")).toBeNull();
    expect(Array.from(lastSentence("字".repeat(200))!)).toHaveLength(80);
  });

  it("gives it for idle bots in scope only, and reads again only once something newer was said", async () => {
    const { call, daemon } = setup({ bots: ["B1", "B3"], project: null });
    daemon.bots_ = [fakeBot("B1", "alpha", { lastActivity: AT }), fakeBot("B2", "beta", { lastActivity: AT }), fakeBot("B3", "busy", { lastActivity: AT, working: true })];
    daemon.chats.set("B1", [line("l1", "First. Second.")]);
    const rows = async () => value<RemoteBotList>(await call("bots.list", {})).bots.map((bot) => [bot.id, bot.last]);
    expect(await rows()).toEqual([["B1", "Second."], ["B3", undefined]]);
    await rows();
    expect(daemon.saidReads).toEqual(["B1"]);
    daemon.chats.get("B1")!.push(line("l2", "Third."));
    daemon.bots_[0] = fakeBot("B1", "alpha", { lastActivity: "2026-12-22T00:01:00.000Z" });
    expect((await rows())[0]).toEqual(["B1", "Third."]);
  });

  it("drops the last sentences first when the list would not fit one frame, without calling it cut", async () => {
    const { call, daemon } = setup();
    const talkers = Array.from({ length: 12 }, (_, i) => fakeBot(`T${i}`, `talker-${i}`, { lastActivity: AT }));
    for (const bot of talkers) daemon.chats.set(bot.id, [line("l", "字".repeat(80))]);
    const bytes = (list: RemoteBotList) => Buffer.byteLength(JSON.stringify({ t: "res", id: "x".repeat(40), ok: true, result: list }));
    const filler = (n: number) => Array.from({ length: n }, (_, i) => fakeBot(`F${String(i).padStart(4, "0")}`, "f"));
    const list = async () => value<RemoteBotList>(await call("bots.list", {}));
    daemon.bots_ = [...talkers];
    const withLast = bytes(await list());
    daemon.bots_ = [...talkers, ...filler(10)];
    const perBot = (bytes(await list()) - withLast) / 10;
    // Fill to about 1 KB under the frame without the sentences, which add about 3 KB.
    const without = withLast - 12 * Buffer.byteLength(`,"last":"${"字".repeat(79)}…"`);
    daemon.bots_ = [...talkers, ...filler(Math.floor((MAX_D_BYTES - 1_500 - without) / perBot))];
    const full = await list();
    expect(full.bots).toHaveLength(daemon.bots_.length);
    expect(full.bots.some((bot) => bot.last)).toBe(false);
    expect(full.cut).toBeUndefined();
    expect(bytes(full)).toBeLessThanOrEqual(MAX_D_BYTES);
  });
});

describe("remote bots.list child chats", () => {
  const AT = "2026-12-22T00:00:00.000Z";
  const workerRow = (id: string, over: Record<string, unknown> = {}) => ({
    id, title: id, status: "running", head: "claude", outputTokens: null, startedAt: 1, endedAt: null, unsettledAt: null, settled: false, prompt: "", ...over,
  });
  // A child chat's row (core/server/bots.ts subBotRows): always "running", newer here than the worker.
  const childRow = (id: string) => workerRow(id, { startedAt: 2, subBot: id });

  it("are not workers: not listed or counted, no last step read, and they leave the bot idle", async () => {
    const { call, daemon } = setup();
    daemon.bots_ = [
      fakeBot("B1", "alpha", { subagentRows: [workerRow("w1"), childRow("C1")] as never }),
      fakeBot("B2", "beta", { lastActivity: AT, subagentRows: [childRow("C2")] as never }),
    ];
    daemon.chats.set("B2", [line("l1", "All done.")]);
    daemon.steps_.set("B1/w1", "Reading");
    daemon.steps_.set("B1/C1", "Chatting");
    const { bots } = value<RemoteBotList>(await call("bots.list", {}));
    expect(bots.map((bot) => bot.workers.map((worker) => worker.id))).toEqual([["w1"], []]);
    expect(daemon.stepReads.join()).not.toContain("C1");
    expect(daemon.stepReads.join()).not.toContain("C2");
    expect(bots[1]!.last).toBe("All done.");
  });
});

describe("remote bots.list earlier questions: the user wrote after", () => {
  const ASKED = "2026-12-22T10:00:00.000Z";
  const BEFORE = "2026-12-22T09:00:00.000Z";
  const AFTER = "2026-12-22T11:00:00.000Z";
  type List = { waiting: Array<{ messageId: string; replied?: true; h?: string; same?: true }> };

  function asking(lines: ReturnType<typeof line>[]) {
    const rig = setup();
    rig.tick();
    rig.daemon.bots_ = [fakeBot("B1", "alpha", { lastActivity: ASKED })];
    rig.daemon.chats.set("B1", lines);
    rig.daemon.waiting_ = { items: [{ botId: "B1", messageId: "q1", text: "Which way?", at: ASKED }], doing: {} };
    const list = async (args: Record<string, unknown> = {}) => value<List>(await rig.call("bots.list", args)).waiting;
    return { ...rig, list };
  }
  const question = line("q1", "Which way?", { time: ASKED });
  const said = (id: string, time: string, over: Record<string, unknown> = {}) => line(id, "words", { role: "user", time, ...over });

  it("says so only for the user's own words written after the question", async () => {
    expect((await asking([question, said("u1", AFTER)]).list())[0]!.replied).toBe(true);
    for (const other of [
      said("u1", BEFORE), said("u1", AFTER, { via: "Some plugin" }), said("u1", AFTER, { queued: true }), said("u1", AFTER, { state: "failed" }),
      line("r1", "report", { role: "relay", time: AFTER }), line("n1", "note", { role: "notice", time: AFTER }), line("b1", "other bot", { time: AFTER }),
    ]) {
      expect((await asking([question, other]).list())[0]).not.toHaveProperty("replied");
    }
  });

  it("is not known, so absent, when the chat was not read or the question has no time", async () => {
    const failing = asking([question, said("u1", AFTER)]);
    failing.daemon.lines = async () => { throw new Error("chat.open failed"); };
    expect((await failing.list())[0]).not.toHaveProperty("replied");
    const timeless = asking([question, said("u1", AFTER)]);
    timeless.daemon.waiting_.items = [{ botId: "B1", messageId: "q1", text: "Which way?" }];
    expect((await timeless.list())[0]).not.toHaveProperty("replied");
  });

  it("reads the chat again only when something newer is in it, then keeps it; the item's hash changes", async () => {
    const { daemon, list, tick } = asking([question]);
    const [first] = await list({ have: [] });
    expect(first).not.toHaveProperty("replied");
    tick();
    expect((await list({ have: [first!.h!] }))[0]).toEqual({ h: first!.h, same: true });
    expect(daemon.peeks).toEqual(["B1"]);
    daemon.chats.get("B1")!.push(said("u1", AFTER));
    daemon.bots_ = [fakeBot("B1", "alpha", { lastActivity: AFTER })];
    tick();
    const [then] = await list({ have: [first!.h!] });
    expect(then).toMatchObject({ messageId: "q1", replied: true });
    expect(then!.h).not.toBe(first!.h);
    expect(daemon.peeks).toEqual(["B1", "B1"]);
    // Known now: newer lines, the user's words no longer among those held, read nothing and change nothing.
    daemon.chats.set("B1", [question]);
    daemon.bots_ = [fakeBot("B1", "alpha", { lastActivity: "2026-12-22T12:00:00.000Z" })];
    tick();
    expect((await list())[0]!.replied).toBe(true);
    expect(daemon.peeks).toHaveLength(2);
    // A new question reads the chat again; the user's words are gone from it, and the old one stays written after.
    daemon.waiting_.items.push({ botId: "B1", messageId: "q2", text: "And?", at: "2026-12-22T12:00:00.000Z" });
    expect((await list()).map((item) => item.replied)).toEqual([true, undefined]);
    expect(daemon.peeks).toHaveLength(3);
  });

  it("reads a working bot's chat again at most once per 10 s, and a new question at once", async () => {
    const { daemon, list, tick } = asking([question]);
    await list();
    daemon.chats.get("B1")!.push(said("u1", AFTER));
    daemon.bots_ = [fakeBot("B1", "alpha", { lastActivity: AFTER })];
    tick(9_999);
    expect((await list())[0]).not.toHaveProperty("replied");
    expect(daemon.peeks).toHaveLength(1);
    tick(1);
    expect((await list())[0]!.replied).toBe(true);
    expect(daemon.peeks).toHaveLength(2);
    daemon.waiting_.items.push({ botId: "B1", messageId: "q2", text: "And?", at: AFTER });
    await list();
    expect(daemon.peeks).toHaveLength(3);
  });

  it("reads again the chats read longest ago first, at most 12 a list", async () => {
    const { call, daemon, tick } = setup();
    const ids = Array.from({ length: 14 }, (_, i) => `B${i}`);
    const bots = (at: string) => ids.map((id) => fakeBot(id, id, { lastActivity: at }));
    daemon.bots_ = bots(ASKED);
    for (const id of ids) daemon.chats.set(id, [question]);
    daemon.waiting_ = { items: ids.map((botId) => ({ botId, messageId: "q1", text: "Which way?", at: ASKED })), doing: {} };
    await call("bots.list", {});
    await call("bots.list", {});
    daemon.peeks.length = 0;
    daemon.bots_ = bots(AFTER);
    tick();
    await call("bots.list", {});
    daemon.bots_ = bots("2026-12-22T12:00:00.000Z");
    tick();
    await call("bots.list", {});
    expect(daemon.peeks).toHaveLength(24);
    expect(new Set(daemon.peeks).size).toBe(14);
  });

  it("gives a bot whose questions are all earlier its last sentence", async () => {
    const { call, daemon } = asking([question, said("u1", AFTER), line("b1", "Done.", { time: AFTER })]);
    expect(value<RemoteBotList>(await call("bots.list", {})).bots[0]!.last).toBe("Done.");
    // As does a question over 7 days old; a current one keeps the row for the question.
    const old = asking([question, line("b1", "Done.", { time: AFTER })]);
    expect(value<RemoteBotList>(await old.call("bots.list", {})).bots[0]).not.toHaveProperty("last");
    old.tick(7 * 24 * 60 * 60_000);
    expect(value<RemoteBotList>(await old.call("bots.list", {})).bots[0]!.last).toBe("Done.");
  });
});
