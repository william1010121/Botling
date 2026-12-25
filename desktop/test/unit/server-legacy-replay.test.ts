// Exercise the real slot engine, intent runtime and SQLite writer with an observable external handler.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { Command } from "../../src/contract";
import type { Core } from "../../src/core/server";
import { CmdBody } from "../../src/protocol";
import {
  LEGACY_OUTCOME_UNKNOWN, LEGACY_RESERVATION_LIMIT, legacyReservation,
} from "../../src/server/slots/legacy-reservations";
import { cmdHash } from "../../src/server/slots";
import { durabilityGate, migrate, openServerStore, openWriterDb, Writer, type BatchInfo, type Db } from "../../src/server/store";
import { fixture as workerFixture, PROJECT, W1 } from "../agent-owner-fake";
import { entriesOf, harness, outcomeOf, type Harness } from "./server-intents-harness";
import { EPOCH_A, memoryStore } from "./server-slots-harness";

const pluginCases: Array<[string, Command]> = [
  ["plugins.command", { type: "plugins.command", id: "note.refresh" }],
  ["plugins.linkCommand", { type: "plugins.linkCommand", id: "note.open", botId: "B1", messageId: "m1", url: "https://example.test" }],
  ["plugins.tabCommand", { type: "plugins.tabCommand", id: "note.open", botId: "B1", tabId: "t1", url: "https://example.test" }],
  ["plugins.call", { type: "plugins.call", name: "note", method: "refresh", params: {}, from: "frame" }],
];
const agentMessage = { type: "agent.message", botId: PROJECT, subagentId: W1, text: "Also check the second result." } as const;
const cardRedo = { type: "card.redo", botId: PROJECT, taskId: W1 } as const;
const componentCommand = { type: "component.command", botId: PROJECT, messageId: "card-message", index: 0,
  command: "printf fixture", folder: "/fixture", force: true } as const;
const groupB = [agentMessage, cardRedo, componentCommand].map((cmd) => [cmd.type, cmd] as const);
// A second run of these does harm on its own: an add without a requestId is a second routine, an update is started again.
const groupC: Array<[string, Command]> = ([
  { type: "routines.change", botId: PROJECT, operation: "create", kind: "once", at: "2099-01-01T00:00:00", timezone: "Asia/Taipei", task: "fixture" },
  { type: "doctor.updateClaude" },
] as const).map((cmd) => [cmd.type, cmd]);
const cases: ReadonlyArray<readonly [string, Command]> = [...pluginCases, ...groupB, ...groupC];
const call = pluginCases[3][1];
const unknownOutcome = { kind: "refused", reason: "invalid", detail: LEGACY_OUTCOME_UNKNOWN };
const options = { scope: "local" } as const;

const runtimes: Harness[] = [];
const dirs: string[] = [];
const cores: Core[] = [];
async function start(shared?: Parameters<typeof harness>[1]): Promise<Harness> {
  const h = await harness({}, shared);
  runtimes.push(h);
  await h.runtime.idle(); // The effect worker's startup scan is done.
  return h;
}
afterEach(async () => {
  for (const core of cores.splice(0)) await core.shutdown();
  const opened = runtimes.splice(0);
  for (const h of opened) h.close();
  for (const writer of new Set(opened.map((h) => h.writer))) await writer.close();
  for (const db of new Set(opened.map((h) => h.db))) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function bodyOf(h: Harness, cmd: Command, n = 1, floor = 1, origin = "desktop"): CmdBody {
  return CmdBody.parse({
    slot: { origin, originEpoch: EPOCH_A, target: "botId" in cmd ? `bot:${cmd.botId}` : h.serverStream, n },
    cmd, floor, inc: h.inc,
  });
}
function reservationCount(db: Db): number {
  return Number(db.prepare("SELECT COUNT(*) AS count FROM legacy_reservations").get()!.count);
}
function failReceipt(db: Db): void {
  db.exec(`
    CREATE TEMP TRIGGER fail_legacy_receipt BEFORE INSERT ON receipts
    WHEN NEW.cmdHash NOT LIKE 'skip:%'
    BEGIN SELECT RAISE(ABORT, 'injected receipt failure'); END;
  `);
}

it("recovers a valid reservation at startup without warning", async () => {
  const shared = memoryStore();
  await shared.writer.submit((tx) => {
    tx.prepare("INSERT INTO legacy_reservations (origin, originEpoch, target, n, cmdHash) VALUES ('desktop', ?, ?, 1, ?)")
      .run(EPOCH_A, `bot:${PROJECT}`, cmdHash({ cmd: agentMessage, ...options }));
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const h = await start({ ...shared, slots: new Map() });
  expect(reservationCount(h.db)).toBe(0);
  expect(outcomeOf(await h.runtime.receive(bodyOf(h, agentMessage), options))).toEqual(unknownOutcome);
  expect(warn).not.toHaveBeenCalled();
});

async function expectReplay(h: Harness, body: CmdBody, expected: unknown): Promise<void> {
  const first = await h.runtime.receive(body, { ...options, reply: () => { /* connection dropped */ } });
  expect(outcomeOf(first)).toEqual(expected);
  const reply = vi.fn();
  const resent = await h.runtime.receive(body, { ...options, reply });
  expect(first.status).toBe("result");
  if (first.status !== "result") throw new Error("missing first result");
  expect(resent).toEqual({ ...first, fresh: false });
  expect(reply).toHaveBeenCalledExactlyOnceWith(first.message);
  expect(reservationCount(h.db)).toBe(0);
}

it.each(pluginCases)("%s returns the committed result when the first reply was lost", async (_type, cmd) => {
  const h = await start();
  const run = vi.spyOn(h.engine, "run").mockResolvedValue({ result: { updated: true } });
  await expectReplay(h, bodyOf(h, cmd), { kind: "applied", result: { result: { updated: true } } });
  expect(run).toHaveBeenCalledExactlyOnceWith(cmd);
});

function useCoreHandler(h: Harness) {
  const f = workerFixture("codex");
  cores.push(f.core);
  // Permit calls through the real dispatcher without activating background services.
  f.core.activated = true;
  const run = vi.spyOn(h.engine, "run").mockImplementation((cmd) => f.core.handle(cmd, new AbortController().signal));
  return { ...f, run };
}

it.each(groupC)("%s runs once for live copies and returns the committed result when the reply was lost", async (_type, cmd) => {
  const h = await start();
  const run = vi.spyOn(h.engine, "run").mockResolvedValue({ result: true });
  const body = bodyOf(h, cmd);
  const [first, copy] = await Promise.all([h.runtime.receive(body, options), h.runtime.receive(body, options)]);
  expect(outcomeOf(first)).toEqual({ kind: "applied", result: { result: true } });
  expect(outcomeOf(copy)).toEqual(outcomeOf(first));
  await expectReplay(h, bodyOf(h, cmd, 2), { kind: "applied", result: { result: true } });
  expect(run).toHaveBeenCalledTimes(2);
});

it("agent.message gives the worker engine the user's line once when the first reply was lost", async () => {
  const h = await start();
  const f = useCoreHandler(h);
  const agentId = f.registry.byNative(PROJECT, "codex", W1)!.id;
  await expectReplay(h, bodyOf(h, agentMessage), { kind: "applied", result: { agentId, how: "steered", run: 1 } });
  expect(f.host.sent).toEqual([{ id: W1, text: agentMessage.text }]);
});

it("card.redo returns the core's original refusal when the first reply was lost", async () => {
  const h = await start();
  const { run } = useCoreHandler(h);
  await expectReplay(h, bodyOf(h, cardRedo), {
    kind: "refused", reason: "invalid", detail: "not_found: There is no card for that worker.",
  });
  expect(run).toHaveBeenCalledExactlyOnceWith(cardRedo);
});

it.each([false, true])("component.command replays its receipt without further dispatch (approved: %s)", async (approved) => {
  const h = await start();
  const { core, bots } = useCoreHandler(h);
  const bot = bots.get(PROJECT)!;
  const cmd = { ...componentCommand, folder: bot.commandFolder };
  bot.records.push({ id: cmd.messageId, role: "bot", text: "", date: 0,
    displays: [{ name: "fixture", data: "null", command: cmd.command }] });
  if (approved) core.components.commands.approve(cmd.command, cmd.folder);
  const launch = vi.spyOn(core.components.commands, "run").mockResolvedValue(undefined);
  const result = approved ? { accepted: true } : {
    accepted: false, needsApproval: { command: cmd.command, folder: cmd.folder, detail: null, card: "fixture" },
  };
  await expectReplay(h, bodyOf(h, cmd), { kind: "applied", result });
  if (approved) expect(launch).toHaveBeenCalledExactlyOnceWith(`${cmd.messageId}/0`, cmd.command, cmd.folder, true);
  else expect(launch).not.toHaveBeenCalled();
});

it.each([...groupB, ...groupC])("%s settles a lost receipt without re-running in the same runtime", async (_type, cmd) => {
  const h = await start();
  const run = vi.spyOn(h.engine, "run").mockResolvedValue({ result: true });
  const body = bodyOf(h, cmd);
  failReceipt(h.db);
  await expect(h.runtime.receive(body, options)).rejects.toThrow("injected receipt failure");
  expect(reservationCount(h.db)).toBe(1);
  h.db.exec("DROP TRIGGER fail_legacy_receipt");
  expect(outcomeOf(await h.runtime.receive(body, options))).toEqual(unknownOutcome);
  expect(run).toHaveBeenCalledExactlyOnceWith(cmd);
  expect(reservationCount(h.db)).toBe(0);
});

it.each(cases)("%s survives a restart after the handler ran but its receipt failed", async (_type, cmd) => {
  const dir = mkdtempSync(join(tmpdir(), "botling-legacy-replay-"));
  dirs.push(dir);
  const file = join(dir, "server.db");
  const db = openWriterDb(file);
  migrate(db);
  const batches: BatchInfo[] = [];
  const gate = durabilityGate(db);
  const admissionMarks: boolean[] = [];
  const writer = new Writer(db, {
    durability: gate,
    beforeCommit: () => {
      if (reservationCount(db) > 0) admissionMarks.push(gate.marked());
    },
    onBatch: (batch) => batches.push(batch),
  });
  const h = await start({ db, writer, slots: new Map() });
  const body = bodyOf(h, cmd);
  let atDispatch: { batch?: BatchInfo; hash?: string; marked?: boolean } | undefined;
  const run = vi.spyOn(h.engine, "run").mockImplementation(async () => {
    atDispatch = {
      batch: batches.at(-1), hash: legacyReservation(db, body.slot), marked: admissionMarks.at(-1),
    };
    return { result: "external effect happened" };
  });
  failReceipt(db);

  await expect(h.runtime.receive(body, options)).rejects.toThrow("injected receipt failure");
  // Assert outside the handler: LegacyApply catches exceptions thrown by the handler itself.
  expect(atDispatch).toMatchObject({
    batch: { committed: true, durable: true, size: 1 },
    hash: cmdHash({ cmd, ...options }),
    marked: true,
  });
  expect(run).toHaveBeenCalledTimes(1);
  expect(reservationCount(db)).toBe(1);
  h.close();
  await writer.close();
  db.close();

  const reopened = openWriterDb(file); // The TEMP failure trigger is gone. Only the durable fence survives.
  const h2 = await start({ db: reopened, writer: new Writer(reopened), slots: new Map() });
  const rerun = vi.spyOn(h2.engine, "run");
  expect(reservationCount(reopened)).toBe(0);
  expect(await h2.runtime.scope.submit((tx) => h2.runtime.slots.next(tx, body.slot))).toBe(2);
  const conflict = await h2.runtime.receive(body, { scope: "admin" }); // Caller scope is part of the hash.
  expect(outcomeOf(conflict)).toEqual({ kind: "refused", reason: "slot conflict" });
  expect(outcomeOf(await h2.runtime.receive(body, options))).toEqual(unknownOutcome);
  expect(outcomeOf(await h2.runtime.receive(body, options))).toEqual(unknownOutcome);
  expect(rerun).not.toHaveBeenCalled();
  expect(reservationCount(reopened)).toBe(0);
});

it("shares concurrent copies, refuses a same-slot conflict and preserves FIFO and D59 cancel", async () => {
  const h = await start();
  let started!: () => void;
  let finish!: (result: unknown) => void;
  const begun = new Promise<void>((resolve) => { started = resolve; });
  const held = new Promise((resolve) => { finish = resolve; });
  const run = vi.spyOn(h.engine, "run").mockImplementationOnce(() => { started(); return held; }).mockResolvedValue({ result: "next" });
  const body = bodyOf(h, call);
  const next = bodyOf(h, call, 2);
  const first = h.runtime.receive(body, options);
  const copy = h.runtime.receive(body, options);
  await begun;

  const conflicting = bodyOf(h, { type: "plugins.command", id: "note.anotherCommand" });
  expect(outcomeOf(await h.runtime.receive(conflicting, options))).toEqual({ kind: "refused", reason: "slot conflict" });
  expect(await h.runtime.receive(next, options)).toEqual({ status: "dropped" });
  expect(run).toHaveBeenCalledTimes(1);

  const cancelled = h.runtime.slots.cancel(body.slot);
  // Place a barrier after the cancel's decision to wait. It must not write a cancellation for the begun slot.
  await h.runtime.scope.submit(() => undefined);
  expect(h.db.prepare("SELECT 1 FROM cancels").get()).toBeUndefined();
  finish({ result: "first" });
  const [settled, repeated, cancel] = await Promise.all([first, copy, cancelled]);
  expect(settled).toMatchObject({ status: "result", message: { outcome: { kind: "applied", result: { result: "first" } } } });
  expect(repeated).toMatchObject({ status: "result", fresh: false, message: { outcome: { kind: "applied", result: { result: "first" } } } });
  expect(cancel).toEqual({ status: "too late", message: settled.status === "result" && settled.message });
  expect(outcomeOf(await h.runtime.receive(next, options))).toMatchObject({ kind: "applied", result: { result: "next" } });
  expect(run).toHaveBeenCalledTimes(2);
});

it("settles a recovered reservation when cancelled, including a prior floor advance", async () => {
  const h = await start();
  const run = vi.spyOn(h.engine, "run").mockResolvedValue({ result: true });
  const body = bodyOf(h, call, 3, 3);
  failReceipt(h.db);
  await expect(h.runtime.receive(body, options)).rejects.toThrow("injected receipt failure");
  h.db.exec("DROP TRIGGER fail_legacy_receipt");
  const h2 = await start({ db: h.db, writer: h.writer, slots: h.slots });
  const cancel = await h2.runtime.slots.cancel(body.slot);
  expect(cancel).toMatchObject({ status: "too late", message: { outcome: unknownOutcome } });
  expect(outcomeOf(await h2.runtime.receive(body, options))).toEqual(unknownOutcome);
  expect(outcomeOf(await h2.runtime.receive(bodyOf(h2, call), options))).toEqual({ kind: "skipped" });
  expect(entriesOf(h2.db, h2.serverStream).map(({ kind }) => kind)).toEqual(["cmd.skipped", "cmd.refused"]);
  expect(h2.engine.runs).toHaveLength(0);
  expect(run).toHaveBeenCalledTimes(1);
});

it("evicts a reservation when a later floor skips it, with no second effect on replay", async () => {
  const h = await start();
  const run = vi.spyOn(h.engine, "run").mockResolvedValue({ result: true });
  const body = bodyOf(h, call);
  failReceipt(h.db);
  await expect(h.runtime.receive(body, options)).rejects.toThrow("injected receipt failure");
  h.db.exec("DROP TRIGGER fail_legacy_receipt");
  expect(outcomeOf(await h.runtime.receive(bodyOf(h, call, 2, 2), options))).toMatchObject({ kind: "applied" });
  expect(reservationCount(h.db)).toBe(0);
  expect(outcomeOf(await h.runtime.receive(body, options))).toEqual({ kind: "skipped" });
  expect(run).toHaveBeenCalledTimes(2);
});

async function seedReservations(h: Harness): Promise<CmdBody[]> {
  // The insertion order intentionally differs from the lexical origin order.
  const bodies = Array.from({ length: LEGACY_RESERVATION_LIMIT }, (_, index) =>
    bodyOf(h, call, 1, 1, `old-${LEGACY_RESERVATION_LIMIT - index}`));
  const hash = cmdHash({ cmd: call, ...options });
  await h.writer.submit((tx) => {
    const seed = tx.prepare("INSERT INTO legacy_reservations (origin, originEpoch, target, n, cmdHash) VALUES (?, ?, ?, 1, ?)");
    for (const { slot } of bodies) seed.run(slot.origin, slot.originEpoch, slot.target, hash);
  });
  return bodies;
}

async function corruptReservation(h: Harness, { slot }: CmdBody): Promise<void> {
  await h.writer.submit((tx) => {
    tx.prepare("UPDATE legacy_reservations SET origin = '' WHERE origin = ? AND originEpoch = ? AND target = ? AND n = ?")
      .run(slot.origin, slot.originEpoch, slot.target, slot.n);
  });
}

async function expectReclaim(oldestState: "idle" | "active" | "malformed") {
  const h = await start();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const run = vi.spyOn(h.engine, "run").mockResolvedValue({ result: true });
  const [oldest, second, younger] = await seedReservations(h);
  expect(reservationCount(h.db)).toBe(LEGACY_RESERVATION_LIMIT);
  if (oldestState === "malformed") await corruptReservation(h, oldest);
  const finish = oldestState === "active" ? h.runtime.slots.begin(oldest.slot, cmdHash({ cmd: call, ...options })) : undefined;
  try {
    const reclaimed = oldestState === "idle" ? oldest : second;
    const untouched = oldestState === "idle" ? second : oldest;
    const untouchedSlot = oldestState === "malformed" ? { ...untouched.slot, origin: "" } : untouched.slot;
    const fresh = bodyOf(h, call, 1, 1, "new-origin");
    expect(outcomeOf(await h.runtime.receive(fresh, options))).toMatchObject({ kind: "applied" });
    expect(await h.runtime.scope.submit((tx) => h.runtime.slots.next(tx, fresh.slot))).toBe(2);
    expect(reservationCount(h.db)).toBe(LEGACY_RESERVATION_LIMIT - 1);
    expect(legacyReservation(h.db, untouchedSlot)).toBeDefined();
    expect(legacyReservation(h.db, younger.slot)).toBeDefined();
    expect(legacyReservation(h.db, reclaimed.slot)).toBeUndefined();
    expect(outcomeOf(await h.runtime.receive(reclaimed, options))).toEqual(unknownOutcome);
    expect(run).toHaveBeenCalledTimes(1);
    if (oldestState !== "malformed") expect(warn).not.toHaveBeenCalled();
  } finally {
    finish?.("not run");
  }
}

it.each(["idle", "active"] as const)("reclaims the oldest idle reservation at capacity (oldest: %s)", expectReclaim);

it("counts a table of malformed rows before startup and recovers all capacity at startup", async () => {
  const h = await start();
  await h.writer.submit((tx) => {
    const seed = tx.prepare("INSERT INTO legacy_reservations (origin, originEpoch, target, n, cmdHash) VALUES ('', ?, ?, ?, ?)");
    for (let n = 1; n <= LEGACY_RESERVATION_LIMIT; n += 1) {
      seed.run(EPOCH_A, `bot:${PROJECT}`, n, "private-corrupted-row-content");
    }
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const run = vi.spyOn(h.engine, "run");
  const refused = { kind: "refused", reason: "invalid", detail: "The server has too many unfinished legacy commands." };
  expect(outcomeOf(await h.runtime.receive(bodyOf(h, agentMessage), options))).toEqual(refused);
  expect(outcomeOf(await h.runtime.receive(bodyOf(h, agentMessage, 2), options))).toEqual(refused);
  expect(reservationCount(h.db)).toBe(LEGACY_RESERVATION_LIMIT);
  expect(run).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledExactlyOnceWith(`[botlingd] Malformed legacy reservations: ${LEGACY_RESERVATION_LIMIT}.`);

  h.close();
  const restarted = await start({ db: h.db, writer: h.writer, slots: new Map() });
  expect(reservationCount(h.db)).toBe(0);
  expect(warn).toHaveBeenCalledTimes(1);
  const resumed = vi.spyOn(restarted.engine, "run").mockResolvedValue({ result: true });
  expect(outcomeOf(await restarted.runtime.receive(bodyOf(restarted, agentMessage, 3), options))).toMatchObject({ kind: "applied" });
  expect(resumed).toHaveBeenCalledExactlyOnceWith(agentMessage);
});

it("deletes malformed reservations at startup and preserves valid reservations and their receipts", async () => {
  const h = await start();
  const body = bodyOf(h, call);
  const ahead = bodyOf(h, call, 3);
  const hash = cmdHash({ cmd: call, ...options });
  await h.writer.submit((tx) => {
    const seed = tx.prepare("INSERT INTO legacy_reservations (origin, originEpoch, target, n, cmdHash) VALUES (?, ?, ?, ?, ?)");
    seed.run("", body.slot.originEpoch, body.slot.target, body.slot.n, hash);
    seed.run(body.slot.origin, body.slot.originEpoch, body.slot.target, body.slot.n, hash);
    seed.run(ahead.slot.origin, ahead.slot.originEpoch, ahead.slot.target, ahead.slot.n, hash);
    seed.run(body.slot.origin, body.slot.originEpoch, body.slot.target, 9_223_372_036_854_775_807n, hash);
  });
  h.close();
  const restarted = await start({ db: h.db, writer: h.writer, slots: new Map() });
  expect(reservationCount(h.db)).toBe(1);
  expect(legacyReservation(h.db, ahead.slot)).toBe(hash);
  expect(await restarted.runtime.scope.submit((tx) => restarted.runtime.slots.next(tx, body.slot))).toBe(2);
  const run = vi.spyOn(restarted.engine, "run");
  expect(outcomeOf(await restarted.runtime.receive(body, options))).toEqual(unknownOutcome);
  expect(run).not.toHaveBeenCalled();
});

it("reclaims an idle reservation after a malformed row at capacity", () => expectReclaim("malformed"));

it.each([false, true])("stores a refusal when nothing can be reclaimed (malformed row: %s)", async (malformed) => {
  const h = await start();
  const run = vi.spyOn(h.engine, "run").mockResolvedValue({ result: true });
  const bodies = await seedReservations(h);
  if (malformed) await corruptReservation(h, bodies[0]);
  const hash = cmdHash({ cmd: call, ...options });
  const finishes = (malformed ? bodies.slice(1) : bodies).map(({ slot }) => h.runtime.slots.begin(slot, hash));
  try {
    const body = bodyOf(h, agentMessage);
    const refused = { kind: "refused", reason: "invalid", detail: "The server has too many unfinished legacy commands." };
    const reply = vi.fn();
    expect(outcomeOf(await h.runtime.receive(body, { ...options, reply }))).toEqual(refused);
    expect(reply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: refused, seq: expect.any(Number) }));
    expect(reservationCount(h.db)).toBe(LEGACY_RESERVATION_LIMIT);
    expect(outcomeOf(await h.runtime.receive(body, options))).toEqual(refused);
    expect(run).not.toHaveBeenCalled();
    const next = bodyOf(h, { type: "chat.read", botId: PROJECT }, 2);
    expect(outcomeOf(await h.runtime.receive(next, options))).toMatchObject({ kind: "applied" });
    expect(run).toHaveBeenCalledExactlyOnceWith(next.cmd);
  } finally {
    for (const finish of finishes) finish("not run");
  }
});

it.each(cases)("%s does not reserve or run on the wrong target", async (_type, cmd) => {
  const h = await start();
  const run = vi.spyOn(h.engine, "run");
  const body = bodyOf(h, cmd);
  const wrongTarget = { ...body, slot: { ...body.slot, target: "bot:B2" } };
  expect(outcomeOf(await h.runtime.receive(wrongTarget, options))).toMatchObject({ kind: "refused", reason: "invalid" });
  const weakScope = { ...wrongTarget, slot: { ...wrongTarget.slot, n: 2 } };
  expect(outcomeOf(await h.runtime.receive(weakScope, { scope: "reply" }))).toMatchObject({ kind: "refused", reason: "scope" });
  expect(reservationCount(h.db)).toBe(0);
  expect(run).not.toHaveBeenCalled();
});

it("settles D59 cancel in the same runtime after the handler receipt fails", async () => {
  const h = await start();
  const run = vi.spyOn(h.engine, "run").mockResolvedValue({ result: true });
  const body = bodyOf(h, call);
  failReceipt(h.db);
  await expect(h.runtime.receive(body, options)).rejects.toThrow("injected receipt failure");
  h.db.exec("DROP TRIGGER fail_legacy_receipt");
  expect(h.runtime.slots.begunCount(body.slot)).toBe(0);
  expect(await h.runtime.slots.cancel(body.slot)).toMatchObject({ status: "too late", message: { outcome: unknownOutcome } });
  expect(outcomeOf(await h.runtime.receive(body, options))).toEqual(unknownOutcome);
  expect(run).toHaveBeenCalledTimes(1);
});

it("opens only when the required reservation table is present", async () => {
  const dir = mkdtempSync(join(tmpdir(), "botling-legacy-replay-open-"));
  dirs.push(dir);
  const store = await openServerStore(dir, { compaction: false });
  try {
    expect(await store.submit((tx) => reservationCount(tx))).toBe(0);
    await store.submit((tx) => tx.exec("DROP TABLE legacy_reservations"));
  } finally {
    await store.close();
  }
  // The file still reports the latest schema version, so migration cannot silently recreate the table.
  await expect(openServerStore(dir, { compaction: false })).rejects.toThrow("required migration v17 did not create legacy_reservations");
});

it("refuses without an accepted scope or a committed reservation; a cancelled slot never runs", async () => {
  const h = await start();
  const run = vi.spyOn(h.engine, "run").mockResolvedValue({ result: true });
  const body = bodyOf(h, call);
  await expect(h.runtime.receive({ ...body, scope: "local" }, {} as never)).rejects.toThrow("scope");
  h.db.exec("CREATE TEMP TRIGGER fail_reservation BEFORE INSERT ON legacy_reservations BEGIN SELECT RAISE(ABORT, 'admission failure'); END;");
  await expect(h.runtime.receive(body, options)).rejects.toThrow("admission failure");
  h.db.exec("DROP TRIGGER fail_reservation");
  expect(await h.runtime.slots.cancel(body.slot)).toEqual({ status: "cancelled ahead" });
  expect(outcomeOf(await h.runtime.receive(body, options))).toEqual({ kind: "cancelled" });
  expect(reservationCount(h.db)).toBe(0);
  expect(run).not.toHaveBeenCalled();
});

it("rechecks authorization after the reservation commit and before dispatch", async () => {
  let revoked = false;
  const { db, writer } = memoryStore({
    onBatch: () => { if (reservationCount(db) > 0) revoked = true; },
  });
  const h = await start({ db, writer, slots: new Map() });
  const run = vi.spyOn(h.engine, "run");
  const original = h.runtime.slots.denies.bind(h.runtime.slots);
  vi.spyOn(h.runtime.slots, "denies").mockImplementation((tx, input) =>
    revoked ? { reason: "grant", detail: "grant revoked" } : original(tx, input));
  expect(outcomeOf(await h.runtime.receive(bodyOf(h, call), options))).toEqual({
    kind: "refused", reason: "grant", detail: "grant revoked",
  });
  expect(revoked).toBe(true);
  expect(run).not.toHaveBeenCalled();
  expect(reservationCount(h.db)).toBe(0);
});

it("refuses a protected copy that conflicts with a legacy command already running on that slot", async () => {
  const h = await start();
  let started!: () => void;
  let finish!: (result: unknown) => void;
  const begun = new Promise<void>((resolve) => { started = resolve; });
  const held = new Promise((resolve) => { finish = resolve; });
  const run = vi.spyOn(h.engine, "run").mockImplementationOnce(() => { started(); return held; });
  const body = bodyOf(h, { type: "plugins.enable", name: "note", enabled: true });
  const first = h.runtime.receive(body, options);
  await begun;
  try {
    const conflict = await h.runtime.receive(bodyOf(h, call), options);
    expect(outcomeOf(conflict)).toEqual({ kind: "refused", reason: "slot conflict" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(reservationCount(h.db)).toBe(0);
  } finally {
    finish({ result: "first" });
    await first;
  }
  expect(outcomeOf(await first)).toMatchObject({ kind: "applied", result: { result: "first" } });
});

it("does not dispatch a fence skipped by a later floor in the same admission batch", async () => {
  const h = await start();
  const run = vi.spyOn(h.engine, "run").mockResolvedValue({ result: true });
  const first = bodyOf(h, call);
  const next = bodyOf(h, { type: "plugins.command", id: "note.refresh" }, 2, 2);
  const [skipped, settled] = await Promise.all([h.runtime.receive(first, options), h.runtime.receive(next, options)]);
  expect(outcomeOf(skipped)).toEqual({ kind: "skipped" });
  expect(outcomeOf(settled)).toMatchObject({ kind: "applied" });
  expect(run).toHaveBeenCalledExactlyOnceWith(next.cmd);
});
