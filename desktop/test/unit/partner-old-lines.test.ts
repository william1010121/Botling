// A partner head's change to one of its own old lines must not re-add that line to the shared chat as new.
// Seen 2026-11-13: the first Antigravity turn after a restart projected every old worker of the agy head
// (WorkerCore.projectAll -> Bot.projectWorker -> subagentChanged -> message.updated). The main chat keeps only
// its newest 500 lines (HISTORY_LIMIT), so the Oct 30-Nov 5 dispatch lines were no longer in it; fromPartner
// then pushed each one to the end, and catch-up summarized them as 12 new Antigravity replies.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../helpers";
import { Bot, type BotOptions } from "../../src/core/bot";
import type { Event } from "../../src/contract";
import type { AgentPort } from "../../src/core/agent-registry";
import type { ChatRecord, Role } from "../../src/core/store/records";
import type { WorkerLedgerRecord } from "../../src/core/worker-core/ledger";
import { botInternals, fake } from "../helpers/typed-fakes";
import { mainProfile } from "../../src/core/store/workspace";
import { ProcessLedger } from "../../src/core/process/ledger";

const roots: string[] = [], bots: Bot[] = [];
const updatedEvents = (sent: { mock: { calls: [Event][] } }) => sent.mock.calls.flatMap(([e]) => (e.type === "subagent.updated" ? [e] : []));
beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  for (const bot of bots.splice(0)) await bot.shutdown({ tidy: false });
  vi.clearAllTimers(); vi.useRealTimers();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const DAY = 86_400;
const OLD = "F316ACE1-263D-4F3D-A03D-D90D523198B7", NEW = "D69F9704-E70F-4735-806C-093D917A3DD8";
const U1 = "A32DE800-0000-4000-8000-000000000001", B1 = "F412891F-0000-4000-8000-000000000002", U2 = "DBDEB39C-0000-4000-8000-000000000003";
const line = (id: string, role: Role, text: string, date: number, extra: Partial<ChatRecord> = {}): ChatRecord => ({ id, role, text, date, ...extra });

function fixture() {
  const root = tempDir("partner-old-lines"); roots.push(root);
  const profile = mainProfile(root);
  const now = 816_249_000;
  // The partner's own file still holds an old dispatch line (with its worker's step) that the shared chat
  // has already dropped from its window.
  const old = line(OLD, "bot", "已建立並派發完整的全架構調查任務（Task ID: 7abfa93b）。", now - 14 * DAY, {
    engine: "codex", state: "done",
    steps: [{ id: "w1", kind: "subagent", tool: "Agent", title: "arch-investigation", failed: false, done: true }],
  });
  const recent = [
    line(U1, "user", "現在的進度怎麼樣", now - 60),
    line(B1, "bot", "現在卡在你這邊。", now - 50, { engine: "claude", state: "done" }),
    line(U2, "user", "你可以幫我確認一下他的條件嗎。", now - 10, { to: "codex" }),
  ];
  mkdirSync(profile.storeDir, { recursive: true });
  writeFileSync(join(profile.storeDir, "chat.json"), JSON.stringify(recent));
  mkdirSync(join(profile.storeDir, "partner-codex"), { recursive: true });
  writeFileSync(join(profile.storeDir, "partner-codex", "chat.json"), JSON.stringify([old]));
  const events: Event[] = [];
  const options = (primary?: Bot): BotOptions => ({
    profile, primary, engine: primary ? "codex" : "claude", deferStartup: true,
    headConfig() { throw Error("No CLI in this test"); }, prompts() { throw Error("No turn"); },
    ledger: new ProcessLedger(join(root, "ledger.json")), emit: (event) => events.push(event), log: vi.fn(),
    approvalTimeoutMs: 100, idleMs: 100, interruptGraceMs: 100,
  });
  const primary = new Bot(options()); bots.push(primary);
  const partner = new Bot(options(primary)); bots.push(partner);
  return { primary, partner, events, old };
}

it("a partner's update to an old line outside the shared chat does not append it as a new line", () => {
  const f = fixture();
  const before = f.primary.records.map((record) => record.id);
  // What Bot.projectWorker -> subagentChanged does for an old worker when the partner head's worker core starts.
  const record = f.partner.records.find((r) => r.id === OLD)!;
  f.partner.changed(record);
  expect(f.primary.records.map((r) => r.id)).toEqual(before);
  expect(f.events.some((e) => e.type === "message.added" && e.message?.id === OLD)).toBe(false);
});

it("a partner's genuinely new line still joins the shared chat", () => {
  const f = fixture();
  const fresh = line(NEW, "bot", "已派出 1 個研究工作代理。", 816_249_100, { engine: "codex", state: "done" });
  f.partner.add(fresh);
  expect(f.primary.records.at(-1)?.id).toBe(NEW);
});

it("re-drawing an old worker's row at the partner head's start does not bring its dispatch line back as new", () => {
  const f = fixture();
  const before = f.primary.records.map((r) => r.id);
  // Its row, as the worker ledger projects it when the head's worker core starts (projectAll).
  f.partner.onSubagentItem({ kind: "subagentStarted", id: "w1", description: "arch-investigation", type: "agy-worker", prompt: "Work", background: true });
  f.partner.subagentChanged(f.partner.subagents.get("w1"));
  expect(f.primary.records.map((r) => r.id)).toEqual(before);
});

it("a partner line it moves below your new line (joinTurn: removed, then added) stays in the shared chat", () => {
  const f = fixture();
  const fresh = line(NEW, "bot", "查到一半。", 816_249_100, { engine: "codex", state: "streaming" });
  f.partner.add(fresh, { archive: false });
  f.partner.records.splice(f.partner.records.indexOf(fresh), 1);
  f.partner.emit({ type: "message.removed", botId: "x", messageId: NEW });
  f.partner.add(fresh, { archive: false });
  expect(f.primary.records.filter((r) => r.id === NEW)).toHaveLength(1);
  expect(f.primary.records.at(-1)?.id).toBe(NEW);
});

// Seen 2026-11-18 (build cb8bfcba): WorkerCore.projectAll re-projects every old worker when a bot starts; 230 of them
// each built a subagent view, wrote subagents.json and emitted a `subagent.updated` the log already held, which made
// runtime.start wait about 5 s. An unchanged row is told to the registry and nothing else.
it("an old worker re-projected unchanged at the head's start only tells the registry: no save, no subagent.updated", () => {
  const f = fixture();
  const bot = f.partner;
  const agents = { observed: vi.fn(), ended: vi.fn(), retained: () => new Set<string>(), movedOut: () => new Map() };
  bot.options.agents = fake<AgentPort>(agents);
  bot.onSubagentItem({ kind: "subagentStarted", id: "w1", description: "arch-investigation", type: "agy-worker", prompt: "Work", background: true });
  const ledger = fake<WorkerLedgerRecord>({ v: 3, id: "w1", engine: "agy", adapter: "agy-acp", name: "arch-investigation", status: "done", run: 1,
    report: { status: "done", state: "none", text: "報告完成。", attempts: 0 }, createdAt: 1, endedAt: 2 });
  const sent = vi.spyOn(bot, "emit");
  const saved = vi.spyOn(bot, "saveSubagents");
  const updates = () => updatedEvents(sent).length;
  botInternals(bot).projectWorker(ledger); // its end: the row changes, it is saved and told
  const updatesAfterEnd = updates(), savesAfterEnd = saved.mock.calls.length;
  expect(updatesAfterEnd).toBeGreaterThanOrEqual(1);
  expect(savesAfterEnd).toBeGreaterThanOrEqual(1);
  const observed = agents.observed.mock.calls.length;
  botInternals(bot).projectWorker(structuredClone(ledger)); // projectAll at the next start: nothing changed
  botInternals(bot).projectWorker(structuredClone(ledger));
  expect(updates()).toBe(updatesAfterEnd);
  expect(saved.mock.calls.length).toBe(savesAfterEnd);
  expect(agents.observed.mock.calls.length).toBe(observed + 2); // the registry still hears of each
  // The final state is the one told at the end.
  const last = updatedEvents(sent).at(-1);
  expect(last?.subagent.status).not.toBe("running");
});

// A row the start itself changed (a crash cut the worker off; subagents.json older than the ledger) was told to nobody,
// so the first projection after it must tell it in full: the log, the plugins (workerEnded) and the windows hold "running".
it("a row the start changed (a worker cut off by a crash) is told in full by the next projection, once", () => {
  const f = fixture();
  const bot = f.partner; // no registry here: the row is still told (the test of the guard on `agents`)
  bot.onSubagentItem({ kind: "subagentStarted", id: "w2", description: "cut-off", type: "agy-worker", prompt: "Work", background: true });
  const cut = fake<WorkerLedgerRecord>({ v: 3, id: "w2", engine: "agy", adapter: "agy-acp", name: "cut-off", status: "interrupted", interruptedBy: "crash", run: 1,
    report: { status: "interrupted", state: "none", text: "The app went away.", attempts: 0 }, createdAt: 1, endedAt: 2 });
  const sent = vi.spyOn(bot, "emit");
  const updates = () => updatedEvents(sent).length;
  botInternals(bot).projectWorker(structuredClone(cut), true); // projectLedgerAtStart: the row turns interrupted, nobody is told
  expect(updates()).toBe(0);
  botInternals(bot).projectWorker(structuredClone(cut)); // the core's first projection: the log still says running
  expect(updates()).toBe(1);
  const told = updatedEvents(sent)[0];
  expect(told?.subagent.status).not.toBe("running");
  botInternals(bot).projectWorker(structuredClone(cut)); // and not again
  expect(updates()).toBe(1);
});

it("an old worker re-projected unchanged when its head starts does not redraw the line that sent it", () => {
  const f = fixture();
  const bot = f.partner;
  const agents = { observed: vi.fn(), ended: vi.fn(), retained: () => new Set<string>(), movedOut: () => new Map() };
  bot.options.agents = fake<AgentPort>(agents);
  bot.onSubagentItem({ kind: "subagentStarted", id: "w1", description: "arch-investigation", type: "agy-worker", prompt: "Work", background: true });
  const ledger = fake<WorkerLedgerRecord>({ v: 3, id: "w1", engine: "agy", adapter: "agy-acp", name: "arch-investigation", status: "done", run: 1,
    report: { status: "done", state: "none", text: "報告完成。", attempts: 0 }, createdAt: 1, endedAt: 2 });
  // What the partner itself sends (before the shared chat's own rule in fromPartner).
  const sent = vi.spyOn(bot, "emit");
  const redrawn = () => sent.mock.calls.filter(([e]) => e.type === "message.updated" && e.message?.id === OLD).length;
  botInternals(bot).projectWorker(ledger); // its end: the row changes, the line is drawn again
  expect(redrawn()).toBe(1);
  const observed = agents.observed.mock.calls.length;
  botInternals(bot).projectWorker(structuredClone(ledger)); // WorkerCore.projectAll at the next head start: nothing changed
  expect(redrawn()).toBe(1);
  expect(agents.observed.mock.calls.length).toBe(observed + 1); // the registry still hears of it
});

// app_wait: the wait can end with no other run (stopped by the user while the report is delivered), so nothing but the
// wait changes on the row. The line that sent the worker is drawn again all the same, or its card stays at waiting.
it("draws the sending line again when a worker's wait ends and nothing else changed", () => {
  const f = fixture();
  // The main head's own worker and line (the shared chat draws a partner head's line from its own book).
  f.primary.add(line(NEW, "bot", "已派出 worker。", 816_249_100, { engine: "claude", state: "done", steps: [{ id: "w1", kind: "subagent", tool: "Agent", title: "arch-investigation", failed: false, done: true }] }));
  f.primary.onSubagentItem({ kind: "subagentStarted", id: "w1", description: "arch-investigation", type: "claude-worker", prompt: "Work", background: true });
  const row = f.primary.subagents.get("w1")!;
  row.status = "completed";
  row.wait = { routine: "R", label: "training", until: 816_252_600 };
  const drawn = () => f.events.flatMap((event) => (event.type === "message.updated" && event.message.id === NEW ? [event.message.steps?.[0]?.status] : []));
  f.primary.subagentChanged(row);
  expect(drawn().at(-1)).toBe("waiting");
  f.events.length = 0;
  delete row.wait;
  f.primary.subagentChanged(row);
  expect(drawn()).toEqual(["completed"]);
  // Nothing changed: not drawn again.
  f.events.length = 0;
  f.primary.subagentChanged(row);
  expect(drawn()).toEqual([]);
});
