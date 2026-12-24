// A sub bot's routines (its own .bot/sub-bots/<id>/routines.cron) belong to the sub bot: its chat
// shows them with the rest of its scheduled work, they run in its own chat, and a job the bot adds
// by editing the file reaches the chat without waiting for the job to run. Its project bot and an
// unrelated project never show them.
import { afterEach, expect, it, vi } from "vitest";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const fixture = vi.hoisted(() => {
  class Head {
    running = false; pid = 0; exited = Promise.resolve(); completionDependencies: any[] = []; sent: string[] = [];
    constructor(readonly config: any, readonly handlers: any) {}
    start() { this.running = true; queueMicrotask(() => this.handlers.onItem({ kind: "init", sessionId: this.config.sessionId })); }
    send(text: string, messageId: string) {
      this.sent.push(text);
      fixture.sends.push({ engine: this.constructor.name, words: text, messageId });
      this.handlers.onItem({ kind: "assistantText", text: "fixture reply" });
    }
    steer(text: string) { this.sent.push(text); return true; }
    finish() { this.running = false; this.handlers.onExit({ code: 0, signal: null, stderr: "", expected: true, silent: false }); }
    async terminate() { this.finish(); return { killed: [], forced: false }; }
  }
  return { Head, sends: [] as { engine: string; words: string; messageId: string }[] };
});
vi.mock("../../src/core/agent/head", async (original) => { const { HEAD_CAPABILITIES } = await import('../../src/core/agent/head-adapter'); return { ...await original<any>(), ClaudeHead: class Claude extends fixture.Head { readonly engine = 'claude' as const; readonly capabilities = HEAD_CAPABILITIES.claude; get nativeConfig() { return Reflect.get(this, "config"); } } }; });
vi.mock("../../src/core/agent/codex", async (original) => { const { HEAD_CAPABILITIES } = await import('../../src/core/agent/head-adapter'); return { ...await original<any>(), CodexHead: class Codex extends fixture.Head { readonly engine = 'codex' as const; readonly capabilities = HEAD_CAPABILITIES.codex; } }; });
vi.mock("../../src/core/agent/agy-acp-verify", () => ({ verifyAcpRuntime() {} }));
vi.mock("../../src/core/agent/agy-acp-head", async () => { const { HEAD_CAPABILITIES } = await import('../../src/core/agent/head-adapter'); return { AgyAcpHead: class extends fixture.Head { readonly engine = 'agy' as const; readonly capabilities = HEAD_CAPABILITIES.agy; } }; });
import { Bot } from "../../src/core/bot";
import { projectProfile, type BotProfile } from "../../src/core/store/workspace";
import { botPrompts } from "../../src/core/prompts";
import { CodexSession, CodexThreads } from "../../src/core/agent/codex";
import * as watch from "../../src/core/routine-watch";
import { RESTART_FILE, RestartJournal } from "../../src/core/restart-continuation";
import { SWAP_FILE, writeHandover, takeHandover } from "../../src/core/hot-swap";
import { parseRoutine, ScheduledRoutineStore } from "../../src/core/routines";
import { tempDir } from "../helpers";

const bots: Bot[] = [];
afterEach(async () => { for (const bot of bots.splice(0)) await bot.shutdown({ tidy: false }); });

const EEG = "525203F0-FF85-4BAD-92D3-C77EA8B633F2";
const SUB = "55AF89BC-26C8-4FA0-96B2-A01777280D81";
const BOTLING = "98BDBF26-850C-4521-AEB4-CCF9073E8BD0";
const JOB = "0,30 * * * * Baseline progress: ssh 4090-2 and report done/running/queued in 3 sentences";
const swiftDate = (ms: number) => (ms - Date.UTC(2001, 0, 1)) / 1000;

function make(root: string, profile: BotProfile, events: any[], routineRuns?: Record<string, number>) {
  mkdirSync(profile.storeDir, { recursive: true });
  writeFileSync(join(profile.storeDir, "bot.json"), JSON.stringify({ engine: "claude", heads: { engines: ["claude"], answerWith: "claude" }, ...(routineRuns ? { routineRuns } : {}) }));
  return openStoredBot(root, profile, events);
}

function openStoredBot(root: string, profile: BotProfile, events: any[]) {
  const bot = new Bot({
    profile, deferStartup: true, ledger: { record() {}, forget() {} } as any,
    headConfig(_p, c) { return { ...c, command: "/never-spawn", cwd: profile.folder, allowedTools: [] }; },
    codexConfig(_p, c) { return { command: "/never-spawn", cwd: profile.folder, threads: new CodexThreads(join(root, "threads")), sessionId: c.sessionId, resume: c.resume, model: c.codexModel, effort: c.effort, instructions: c.systemPrompt, workerInstructions: null }; },
    prompts: (engine, heads) => botPrompts({ profile, engine, heads }),
    emit(event: any) { events.push(event); }, log() {}, idleMs: 600_000, approvalTimeoutMs: 1_000, interruptGraceMs: 10,
  });
  bot.activateStartup();
  bots.push(bot);
  return bot;
}

function workspace() {
  const root = tempDir("subbot-routines-root"), eeg = tempDir("subbot-routines-eeg"), botling = tempDir("subbot-routines-botling");
  const subNotes = join(eeg, ".bot", "sub-bots", SUB);
  mkdirSync(subNotes, { recursive: true });
  writeFileSync(join(subNotes, "routines.cron"), `# Routines: one job per line, crontab format.\n${JOB}\n`);
  const profiles = {
    eeg: projectProfile(root, { id: EEG, name: "eeg", folder: eeg, avatar: "triangle" }),
    sub: projectProfile(root, { id: SUB, name: "bench-correction", folder: eeg, avatar: "triangle", job: "Benchmark-correction owner", parent: EEG }),
    botling: projectProfile(root, { id: BOTLING, name: "botling", folder: botling, avatar: "cloud" }),
  };
  return { root, subNotes, profiles };
}

it("a sub bot's routine shows in its own chat snapshot, never its project bot's or another project's", () => {
  const { root, profiles } = workspace();
  const events: any[] = [];
  const sub = make(root, profiles.sub, events), eeg = make(root, profiles.eeg, events), botling = make(root, profiles.botling, events);
  expect(sub.snapshot().routines).toEqual([expect.objectContaining({ kind: "legacy", title: "Baseline progress", cron: "0,30 * * * *", status: "enabled" })]);
  const titles = (bot: Bot) => (bot.snapshot().routines ?? []).map((routine) => routine.title);
  expect(titles(eeg)).not.toContain("Baseline progress");
  expect(titles(botling)).not.toContain("Baseline progress");
});

it("pressing the routine in the background-work row says what it is and which bot's file keeps it", async () => {
  const { root, subNotes, profiles } = workspace();
  const sub = make(root, profiles.sub, []);
  const { text } = await sub.taskOutput("any", `routine:cron:${JOB}`);
  expect(text.split("\n")).toEqual([expect.stringMatching(/^Botling routine · /), "Baseline progress: ssh 4090-2 and report done/running/queued in 3 sentences", `Kept in ${join(subNotes, "routines.cron")}`]);
});

it("a due sub bot routine runs in the sub bot's own chat", () => {
  const { root, profiles } = workspace();
  const events: any[] = [];
  const sub = make(root, profiles.sub, events, { [JOB]: swiftDate(Date.now() - 86_400_000) });
  const eeg = make(root, profiles.eeg, events);
  const now = Date.now();
  sub.checkRoutines(now);
  eeg.checkRoutines(now);
  const dividers = (bot: Bot) => bot.snapshot().messages.filter((message) => message.role === "divider" && message.text.startsWith("Baseline progress"));
  expect(dividers(sub)).toHaveLength(1);
  expect(dividers(eeg)).toHaveLength(0);
});

it("a job the bot writes into its routines.cron reaches its chat at the next routine check", () => {
  const { root, subNotes, profiles } = workspace();
  const events: any[] = [];
  const sub = make(root, profiles.sub, events);
  sub.checkRoutines();
  events.length = 0;
  appendFileSync(join(subNotes, "routines.cron"), "0 9 * * * Morning check: read STATUS.md\n");
  sub.checkRoutines();
  const updated = events.filter((event) => event.type === "routines.updated" && event.botId === SUB).at(-1);
  expect(updated?.routines.map((routine: any) => routine.title)).toEqual(["Baseline progress", "Morning check"]);
  // Nothing changed since: no event again.
  events.length = 0;
  sub.checkRoutines();
  expect(events.filter((event) => event.type === "routines.updated")).toHaveLength(0);
});

it("a script's @once line wakes the bot at the next check, once, and the app takes the line out; added again, it runs again once", () => {
  const { root, profiles } = workspace();
  const eeg = make(root, profiles.eeg, []);
  const file = join(profiles.eeg.folder, ".bot", "routines.cron");
  writeFileSync(file, "# Routines: one job per line, crontab format.\n0 9 * * * Morning check: read STATUS.md\n");
  const noon = new Date(); noon.setHours(12, 0, 10, 0);
  const t0 = noon.getTime();
  eeg.checkRoutines(t0);
  const alerts = () => eeg.snapshot().messages.filter((message) => message.role === "divider" && message.text.startsWith("Alert")).length;
  appendFileSync(file, "@once Alert: disk full on 4090-2\n");
  eeg.checkRoutines(t0 + 1_000); // no waiting for a minute boundary
  expect(alerts()).toBe(1);
  expect(readFileSync(file, "utf8")).toBe("# Routines: one job per line, crontab format.\n0 9 * * * Morning check: read STATUS.md\n");
  eeg.checkRoutines(t0 + 31_000);
  eeg.checkRoutines(t0 + 61_000);
  expect(alerts()).toBe(1);
  appendFileSync(file, "@once Alert: disk full on 4090-2\n");
  eeg.checkRoutines(t0 + 91_000);
  eeg.checkRoutines(t0 + 121_000);
  expect(alerts()).toBe(2);
});

it("checked every 15 s, a five-field job runs once per matching minute, never twice", () => {
  const { root, profiles } = workspace();
  const eeg = make(root, profiles.eeg, []);
  const file = join(profiles.eeg.folder, ".bot", "routines.cron");
  writeFileSync(file, "* * * * * Tick: say tick\n");
  const noon = new Date(); noon.setHours(12, 0, 0, 0);
  const t0 = noon.getTime();
  // 12:00:00 first sight; then every 15 s up to 12:03:45: the 12:01, 12:02 and 12:03 runs, each once.
  for (let t = t0; t < t0 + 4 * 60_000; t += 15_000) eeg.checkRoutines(t);
  expect(eeg.snapshot().messages.filter((message) => message.role === "divider" && message.text.startsWith("Tick")).map((message) => message.text)).toEqual(["Tick · 12:01", "Tick · 12:02", "Tick · 12:03"]);
});

it.each([
  { kind: "recurring", legacy: false, expected: "Codex" },
  { kind: "once", legacy: false, expected: "Codex" },
  { kind: "once", legacy: true, expected: "Claude" },
])("$kind with legacy=$legacy reaches $expected after reload and a repeated clock tick", async ({ kind, legacy, expected }) => {
  const { root, profiles } = workspace();
  const before = make(root, profiles.eeg, []);
  const session = new CodexSession({
    cwd: profiles.eeg.folder, instructions: "fixture", workerInstructions: "fixture", resumeThread: null,
    model: null, workerModel: null, effort: null, restoredWorkers: [], routinesFile: before.routines.routineStorePath,
  });
  session.start();
  session.receive(JSON.stringify({ id: 1, result: {} }));
  session.receive(JSON.stringify({ id: 2, result: { thread: { id: "coord" } } }));
  const due = new Date();
  due.setUTCDate(due.getUTCDate() + 1);
  due.setUTCHours(8, 0, 0, 0);
  const task = kind === "recurring" ? "Half-hour fixture" : "Deadline fixture";
  const args = { operation: "create", kind, task, request_id: kind, timezone: "UTC",
    ...(kind === "once" ? { at: due.toISOString() } : { cron: "*/30 * * * *" }) };
  // The UI creates the same v1 row an old host wrote, without creator metadata.
  // A later idempotent create from Codex must never claim ownership of that row.
  if (legacy) before.changeRoutine(args);
  const reply = session.receive(JSON.stringify({ id: 100, method: "item/tool/call",
    params: { threadId: "coord", turnId: "t1", callId: "create", tool: "app_routines", arguments: args } }));
  expect(reply).toContainEqual(expect.objectContaining({ kind: "item", item: { kind: "routinesChanged" } }));
  await before.shutdown({ tidy: false });
  bots.splice(bots.indexOf(before), 1);

  const after = make(root, profiles.eeg, []);
  fixture.sends.length = 0;
  after.checkRoutines(+due);
  after.checkRoutines(+due);
  await vi.waitFor(() => expect(fixture.sends.some(send => send.words.includes(task))).toBe(true));
  expect(fixture.sends.filter(send => send.words.includes(task)).map(send => send.engine)).toEqual([expected]);
  expect(after.snapshot().messages.filter(line => line.role === "bot").at(-1)?.engine).toBe(expected.toLowerCase());
});

it("settles a headless switch requested while asleep", () => {
  const { root, profiles } = workspace();
  const bot = make(root, profiles.sub, []);

  expect(bot.head).toBeNull();
  bot.settings.switchEngine("codex");

  expect(bot.switchTo).toBeNull();
  expect(bot.engine).toBe("claude");
  expect(bot.head).toBeNull();
});

it("settles a pending headless switch when the bot wakes", () => {
  const { root, profiles } = workspace();
  const bot = make(root, profiles.sub, []);
  const old = bot.ensureHead();
  bot.settings.switchEngine("codex");
  expect(bot.switchTo).toBe("codex");

  old.finish();
  expect(bot.ensureHead().engine).toBe("claude");
  expect(bot.switchTo).toBeNull();
});

it("delivers a Codex routine once during a pending manual handover to Claude", async () => {
  const { root, profiles } = workspace();
  const bot = make(root, profiles.eeg, []);
  // A switch only goes to an engine the bot's heads include (8591c5ddd); make() saves claude alone.
  bot.headsSettings.engines = ["claude", "codex"];
  bot.settings.switchEngine("codex");
  bot.ensureHead();
  bot.settings.switchEngine("claude");
  expect(bot.switchReady).toBe(true);
  vi.spyOn(bot, "maintenance").mockResolvedValue("OK");
  fixture.sends.length = 0;
  const marker = "Fixture scheduled handover check";
  bot.deliverTo("codex", marker, null, { routine: true, origin: "app" });
  await vi.waitFor(() => expect(fixture.sends.some(send => send.words.includes(marker))).toBe(true));
  expect(fixture.sends.filter(send => send.words.includes(marker)).map(send => send.engine)).toEqual(["Codex"]);
  bot.send("Manual switch fixture");
  await vi.waitFor(() => expect(fixture.sends.some(send => send.engine === "Claude" && send.words.includes("Manual switch fixture"))).toBe(true));
});

it("retries a watch after a definite route refusal and suppresses later duplicate wakes", async () => {
  const { root, profiles } = workspace();
  const bot = make(root, profiles.eeg, []);
  const job = parseRoutine("* * * * * Watch fixture: !false")!;
  const codex = bot.options.codexConfig;
  const run = vi.spyOn(watch, "runWatch").mockResolvedValue({ exit: 1, output: "", timedOut: false, ranAt: Date.now() });
  const wakes = () => fixture.sends.filter(send => send.words.includes('Your watch "Watch fixture"'));
  const check = async () => {
    const finished = bot.routines.startWatch("test-watch", job, "false", "codex");
    bot.routines.startWatch("test-watch", job, "false", "codex");
    await finished;
  };
  fixture.sends.length = 0;
  try {
    bot.options.codexConfig = undefined;
    await check();
    expect(wakes()).toHaveLength(0);
    bot.options.codexConfig = codex;
    await check();
    await vi.waitFor(() => expect(wakes().map(send => send.engine)).toEqual(["Codex"]));
    await check();
    expect(run).toHaveBeenCalledTimes(3);
    expect(wakes()).toHaveLength(1);
  } finally {
    bot.options.codexConfig = codex;
    run.mockRestore();
  }
});

it("keeps the wake reservation when dispatch acceptance is uncertain", async () => {
  const { root, profiles } = workspace();
  const bot = make(root, profiles.eeg, []);
  const job = parseRoutine("* * * * * Uncertain fixture: !false")!;
  const run = vi.spyOn(watch, "runWatch").mockResolvedValue({ exit: 1, output: "", timedOut: false, ranAt: Date.now() });
  const route = bot.route.bind(bot);
  const attempts = vi.spyOn(bot, "route").mockImplementationOnce(turn => {
    route(turn);
    throw new Error("Receipt unavailable after enqueue");
  });
  fixture.sends.length = 0;
  try {
    await bot.routines.startWatch("uncertain", job, "false", "claude");
    await bot.routines.startWatch("uncertain", job, "false", "claude");
    expect(run).toHaveBeenCalledTimes(2);
    expect(attempts).toHaveBeenCalledTimes(1);
    expect(fixture.sends.filter(send => send.words.includes('Your watch "Uncertain fixture"'))).toHaveLength(1);
  } finally {
    attempts.mockRestore();
    run.mockRestore();
  }
});

it("sends the due routine to Codex after the old head exits before a pending switch", async () => {
  const { root, profiles } = workspace();
  const bot = make(root, profiles.eeg, []);
  // A switch only goes to an engine the bot's heads include (8591c5ddd); make() saves claude alone.
  bot.headsSettings.engines = ["claude", "codex"];
  bot.settings.switchEngine("codex");
  const old = bot.ensureHead();
  bot.settings.switchEngine("claude");
  old.finish();
  expect(bot.switchTo).toBe("claude");
  vi.spyOn(bot, "maintenance").mockResolvedValue("OK");
  fixture.sends.length = 0;
  const marker = "Routine after old head exit";
  bot.deliverTo("codex", marker, null, { origin: "app", routine: true });
  await vi.waitFor(() => expect(fixture.sends.filter(send => send.words.includes(marker)).map(send => send.engine)).toEqual(["Codex"]));
  if (bot.turn) bot.finishTurn(bot.turn, "done");
  bot.send("Manual after old head exit");
  await vi.waitFor(() => expect(fixture.sends.some(send => send.engine === "Claude" && send.words.includes("Manual after old head exit"))).toBe(true));
});

it.each(["restart", "swap"] as const)("%s journal restores the queued routine to its creator once", async kind => {
  const { root, profiles } = workspace();
  const before = make(root, profiles.eeg, []);
  before.ensureHead();
  before.settings.switchEngine("codex");
  before.holdForSwap(true);
  const marker = "Routine waiting across core replacement";
  const routine = before.deliverTo("codex", marker, null, { origin: "app", routine: true });
  expect(before.queue).toContain(routine);
  // A regular user turn still writes the v1 queued shape (no routine metadata).
  const manual = "Manual waiting across core replacement";
  const manualTurnId = before.send(manual).turnId;
  const manualLine = before.queue.find(turn => turn.id === manualTurnId)!.userId;
  const journal = new RestartJournal(root);
  if (kind === "swap") writeHandover(root, before.swapEntries(false));
  else {
    journal.prepare(before.restartEntries());
    journal.ready();
  }
  await before.shutdown({ tidy: false });
  bots.splice(bots.indexOf(before), 1);

  const after = make(root, profiles.eeg, []);
  fixture.sends.length = 0;
  const recover = () => {
    if (kind === "restart") journal.recover(entry => after.adoptRestart(entry), (_entry, why) => { throw Error(why); });
    else {
      const handover = takeHandover(root);
      if (handover) after.adoptSwap(handover.entries);
    }
  };
  recover();
  recover();
  await vi.waitFor(() => expect(fixture.sends.filter(send => send.messageId === manualLine).map(send => send.engine)).toEqual(["Claude"]));
  // A restart restores both at once, and yours goes first: the routine follows when your turn ends.
  if (kind === "restart") after.finishTurn(after.turn!, "done");
  await vi.waitFor(() => expect(fixture.sends.filter(send => send.words.includes(marker)).map(send => send.engine)).toEqual(["Codex"]));
  expect(after.partners.get("codex")?.turn).toMatchObject({ routine: true, routineEngine: "codex" });
  expect(after.turn?.routineEngine).toBeUndefined();
});

it.each(["restart", "swap"] as const)("%s refuses an unknown saved routine target", kind => {
  const { root, profiles } = workspace();
  const bot = make(root, profiles.eeg, []);
  bot.holdForSwap(true);
  bot.deliverTo("claude", "Malformed routing fixture", null, { origin: "app", routine: true });
  const journal = new RestartJournal(root);
  if (kind === "swap") writeHandover(root, bot.swapEntries(false));
  else {
    journal.prepare(bot.restartEntries());
    journal.ready();
  }
  const file = join(root, kind === "swap" ? SWAP_FILE : RESTART_FILE);
  const snapshot = JSON.parse(readFileSync(file, "utf8"));
  snapshot.entries[0].queued[0].routineEngine = "unknown";
  writeFileSync(file, JSON.stringify(snapshot));
  if (kind === "swap") expect(takeHandover(root)?.entries[0]?.queued).toEqual([]);
  else {
    const deliver = vi.fn();
    expect(() => journal.recover(deliver, vi.fn())).toThrow("unreadable");
    expect(deliver).not.toHaveBeenCalled();
  }
});

it.each([true, false])("orphaned swap owner delivers a queued Codex routine only when routable (available=%s)", async available => {
  const { root, profiles } = workspace();
  const before = openStoredBot(root, profiles.eeg, []);
  before.send("Keep Claude busy");
  await vi.waitFor(() => expect(before.turn?.sent && before.head?.running).toBe(true));
  await before.setHeads(["codex"]);
  expect(before.engine).toBe("claude");
  expect(before.switchTo).toBe("codex");
  before.holdForSwap(true);
  before.send("Queued manual message");
  const marker = "Queued Codex routine after setHeads";
  const routine = before.deliverTo("codex", marker, null, { origin: "app", routine: true });
  expect(before.queue).toContain(routine);
  const entries = before.swapEntries(true);
  expect(entries).toMatchObject([{ engine: "claude", sessionId: before.session.sessionId, continue: true,
    queued: [expect.objectContaining({ origin: "user" }), expect.objectContaining({ words: marker, routineEngine: "codex" })] }]);
  writeHandover(root, entries);
  await before.shutdown({ tidy: false });
  bots.splice(bots.indexOf(before), 1);

  expect(JSON.parse(readFileSync(join(profiles.eeg.storeDir, "bot.json"), "utf8"))).toMatchObject({ engine: "codex", heads: { engines: ["codex"] } });
  const after = openStoredBot(root, profiles.eeg, []);
  expect(after.engine).toBe("codex");
  expect(after.partners.has("claude")).toBe(false);
  const freshSession = after.session.sessionId;
  expect(freshSession).not.toBe(entries[0].sessionId);
  const log = vi.spyOn(after.options, "log");
  if (!available) after.options.codexConfig = null;
  fixture.sends.length = 0;
  const recover = () => {
    const handover = takeHandover(root);
    if (handover) after.adoptSwap(handover.entries);
  };
  recover();
  recover();
  if (available) {
    await vi.waitFor(() => expect(fixture.sends.map(send => send.engine)).toEqual(["Codex"]));
    expect(fixture.sends[0].words).toContain(marker);
    expect(after.turn).toMatchObject({ words: marker, routineEngine: "codex" });
  } else {
    expect(fixture.sends).toHaveLength(0);
    expect(after.turn).toBeNull();
    expect(after.queue).toHaveLength(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Codex is not available"));
  }
  expect(after.session.sessionId).toBe(freshSession);
  expect(after.partners.has("claude")).toBe(false);
});

// ---- wait routines (routine-wait.ts) on the Bot: claim, hand-over, restart, pause ----
function waitFixture() {
  const { root, profiles } = workspace();
  const bot = make(root, profiles.eeg, []);
  fixture.sends.length = 0;
  const t0 = Date.now();
  const until = new Date(t0 + 600_000).toISOString();
  const made = bot.routines.scheduledStore!.perform({ operation: "create", kind: "wait", task: "Eval", command: "./check.sh", cron: "* * * * *", timezone: "UTC", until, request_id: "w", worker: "task-7", handover: "h.md" }, t0) as { id: string };
  const output = (text: string, exit = 0) => async () => ({ exit, output: text, timedOut: false, ranAt: Date.now() });
  const run = vi.spyOn(watch, "runWatch").mockImplementation(output("running"));
  const check = async (now: number, target = bot) => {
    const claimed = target.routines.scheduledStore!.claimCheck(made.id, now);
    if (claimed) await target.routines.startWait(claimed, now);
  };
  const wakes = () => fixture.sends.filter((send) => send.words.includes('Your wait "Eval"'));
  const saved = () => bot.routines.scheduledStore!.load()[0]!;
  return { root, profiles, bot, t0, id: made.id, run, output, check, wakes, saved, deadline: t0 + 600_000 };
}

it("a wait wakes once when done and ends; still running wakes nobody", async () => {
  const f = waitFixture();
  try {
    await f.check(f.t0 + 61_000);
    expect(f.wakes()).toHaveLength(0);
    expect(f.saved()).toMatchObject({ state: "pending", wait: { result: "running" } });
    f.run.mockImplementation(f.output("DONE"));
    await f.check(f.t0 + 122_000);
    await vi.waitFor(() => expect(f.wakes()).toHaveLength(1));
    expect(f.saved()).toMatchObject({ state: "fired", wait: { outcome: "done" } });
    await f.check(f.t0 + 183_000);
    await f.check(f.deadline + 1);
    expect(f.wakes()).toHaveLength(1);
    expect(f.bot.routines.routinesView().routines.find((r) => r.id === f.id)).toMatchObject({ status: "fired", next: null, wait: { state: "done", worker: "task-7", handover: "h.md" } });
  } finally { f.run.mockRestore(); }
});

it("a watch named with a colon runs its command at its time, and a passing run wakes nobody", async () => {
  const { root, profiles } = workspace();
  const bot = make(root, profiles.eeg, []);
  fixture.sends.length = 0;
  const t0 = Date.now();
  const run = vi.spyOn(watch, "runWatch").mockResolvedValue({ exit: 0, output: "ok", timedOut: false, ranAt: t0 + 61_000 });
  try {
    for (const [task, command] of [["Eval: run 3", "./a.sh"], ["評估：B", "./b.sh"]]) {
      bot.routines.scheduledStore!.perform({ operation: "create", kind: "watch", task, command, cron: "* * * * *", timezone: "UTC", request_id: command }, t0);
    }
    bot.routines.checkRoutines(t0 + 61_000);
    await vi.waitFor(() => expect((bot.routines as any).watchesRunning.size).toBe(0));
    expect(run.mock.calls.map((call) => call[0]).sort()).toEqual(["./a.sh", "./b.sh"]);
    expect(fixture.sends).toHaveLength(0);
  } finally { run.mockRestore(); }
});

it("the clock starts a wait's check, and one still running is not started twice", async () => {
  const f = waitFixture();
  try {
    let finish!: (value: any) => void;
    f.run.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    f.bot.routines.checkRoutines(f.t0 + 61_000);
    f.bot.routines.checkRoutines(f.deadline + 1);
    expect(f.run).toHaveBeenCalledTimes(1);
    finish({ exit: 0, output: "FAILED", timedOut: false, ranAt: Date.now() });
    await vi.waitFor(() => expect(f.wakes()).toHaveLength(1));
    expect(f.saved()).toMatchObject({ state: "fired", wait: { outcome: "failed" } });
  } finally { f.run.mockRestore(); }
});

it("at the deadline a last check runs, then overdue wakes once; an app closed past it does so at the next start, with the state it kept", async () => {
  const f = waitFixture();
  try {
    f.run.mockImplementation(f.output("ssh: timed out", 255));
    await f.check(f.t0 + 61_000);
    await f.check(f.t0 + 122_000);
    await f.bot.shutdown({ tidy: false });
    const again = openStoredBot(f.root, f.profiles.eeg, []);
    expect(again.routines.scheduledStore!.load()[0]).toMatchObject({ state: "pending", wait: { broken: 2 } });
    again.routines.checkRoutines(f.deadline + 3_600_000);
    await vi.waitFor(() => expect(f.wakes()).toHaveLength(1));
    expect(f.wakes()[0]!.words).toContain("overdue");
    expect(again.routines.scheduledStore!.load()[0]).toMatchObject({ state: "fired", wait: { outcome: "overdue", broken: 3 } });
    again.routines.checkRoutines(f.deadline + 7_200_000);
    expect(f.run).toHaveBeenCalledTimes(3);
  } finally { f.run.mockRestore(); }
});

it("a wait paused or cancelled while its check runs sends nothing", async () => {
  const f = waitFixture();
  try {
    f.run.mockImplementation(async () => {
      f.bot.routines.scheduledStore!.perform({ operation: "pause", id: f.id });
      return { exit: 0, output: "DONE", timedOut: false, ranAt: Date.now() };
    });
    await f.check(f.t0 + 61_000);
    expect(f.wakes()).toHaveLength(0);
    expect(f.saved()).toMatchObject({ state: "paused" });
    expect(f.saved().wait!.outcome).toBeUndefined();
  } finally { f.run.mockRestore(); }
});

it("a refused hand-over is tried again; one that may have arrived is delivery_uncertain and never resent", async () => {
  const f = waitFixture();
  const codex = f.bot.options.codexConfig;
  const route = f.bot.route.bind(f.bot);
  try {
    f.run.mockImplementation(f.output("DONE"));
    const refused = vi.spyOn(f.bot.group, "prepareDelivery").mockImplementationOnce(() => { throw new Error("no head"); });
    await f.check(f.t0 + 61_000);
    expect(f.saved()).toMatchObject({ state: "pending", wait: { result: "done" } });
    expect(f.saved().wait!.outcome).toBeUndefined();
    refused.mockRestore();
    const attempts = vi.spyOn(f.bot, "route").mockImplementationOnce((turn) => { route(turn); throw new Error("Receipt unavailable after enqueue"); });
    await f.check(f.t0 + 122_000);
    await f.check(f.deadline + 1);
    expect(attempts).toHaveBeenCalledTimes(1);
    expect(f.saved()).toMatchObject({ state: "claimed", wait: { outcome: "done" } });
    expect(f.bot.routines.routinesView().routines.find((r) => r.id === f.id)).toMatchObject({ status: "delivery_uncertain" });
    attempts.mockRestore();
  } finally {
    f.bot.options.codexConfig = codex;
    f.run.mockRestore();
  }
});

it("past the deadline a wake that cannot be handed over is retried every few minutes, not on every tick, and at once after a restart", async () => {
  const f = waitFixture();
  try {
    const refused = vi.spyOn(f.bot.group, "prepareDelivery").mockImplementation(() => { throw new Error("no head"); });
    const tick = async (now: number, target = f.bot) => {
      target.routines.checkRoutines(now);
      // The check's own promise chain (mocked run) has finished once the store holds its result.
      await vi.waitFor(() => expect((target.routines as any).watchesRunning.size).toBe(0));
    };
    await tick(f.deadline + 1);
    for (let t = f.deadline + 15_000; t < f.deadline + 5 * 60_000; t += 15_000) await tick(t);
    expect(f.run).toHaveBeenCalledTimes(1);
    await tick(f.deadline + 1 + 5 * 60_000);
    expect(f.run).toHaveBeenCalledTimes(2);
    refused.mockRestore();
    await f.bot.shutdown({ tidy: false });
    const again = openStoredBot(f.root, f.profiles.eeg, []);
    await tick(f.deadline + 2 + 5 * 60_000, again);
    expect(f.run).toHaveBeenCalledTimes(3);
    await vi.waitFor(() => expect(f.wakes()).toHaveLength(1));
    expect(again.routines.scheduledStore!.load()[0]).toMatchObject({ state: "fired", wait: { outcome: "overdue" } });
  } finally { f.run.mockRestore(); }
});

it("a check still running at the deadline is followed by the last one; a wait resumed past its deadline is checked at once", async () => {
  const f = waitFixture();
  try {
    let finish!: (value: any) => void;
    f.run.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    f.bot.routines.checkRoutines(f.deadline - 1);
    f.bot.routines.checkRoutines(f.deadline + 15_000);
    finish({ exit: 0, output: "running", timedOut: false, ranAt: f.deadline + 16_000 });
    await vi.waitFor(() => expect(f.saved()).toMatchObject({ state: "pending", wait: { result: "running" } }));
    await vi.waitFor(() => expect((f.bot.routines as any).watchesRunning.size).toBe(0));
    f.bot.routines.scheduledStore!.perform({ operation: "pause", id: f.id });
    f.bot.routines.checkRoutines(f.deadline + 30_000);
    expect(f.run).toHaveBeenCalledTimes(1);
    f.bot.routines.scheduledStore!.perform({ operation: "resume", id: f.id }, f.deadline + 40_000);
    f.bot.routines.checkRoutines(f.deadline + 45_000);
    await vi.waitFor(() => expect(f.wakes()).toHaveLength(1));
    expect(f.saved()).toMatchObject({ state: "fired", wait: { outcome: "overdue" } });
  } finally { f.run.mockRestore(); }
});

it("a check that ends while the app shuts down keeps and sends nothing", async () => {
  const f = waitFixture();
  try {
    let finish!: (value: any) => void;
    f.run.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const checking = f.check(f.t0 + 61_000);
    await f.bot.shutdown({ tidy: false });
    finish({ exit: 0, output: "DONE", timedOut: false, ranAt: Date.now() });
    await checking;
    expect(f.wakes()).toHaveLength(0);
    expect(f.saved()).toMatchObject({ state: "pending" });
    expect(f.saved().wait!.result).toBeUndefined();
  } finally { f.run.mockRestore(); }
});

it("a real check script: running until its flag is there, then done", async () => {
  const f = waitFixture();
  f.run.mockRestore();
  process.env.BOTLING_PLAIN_SHELL = "1";
  writeFileSync(join(f.profiles.eeg.folder, "check.sh"), "#!/bin/sh\n[ -f flag ] && echo DONE || echo running\n", { mode: 0o755 });
  await f.check(f.t0 + 61_000);
  expect(f.saved()).toMatchObject({ state: "pending", wait: { result: "running" } });
  writeFileSync(join(f.profiles.eeg.folder, "flag"), "");
  await f.check(f.t0 + 122_000);
  await vi.waitFor(() => expect(f.wakes()).toHaveLength(1));
  expect(f.saved()).toMatchObject({ state: "fired", wait: { outcome: "done" } });
});

// A routine keeps the engine that created it; once the bot's heads no longer reach that engine, it wakes the main head.
const storeOf = (bot: Bot) => new ScheduledRoutineStore((bot.routines as any).scheduledStore.file, "agy");
const woke = (words: string) => fixture.sends.filter(send => send.words.includes(words)).map(send => send.engine);
const inTwoMinutes = () => Date.now() + 120_000;

it.each([
  ["recurring", { kind: "recurring", cron: "* * * * *" }, "pending"],
  ["once", { kind: "once", at: new Date(Date.now() + 60_000).toISOString() }, "fired"],
] as const)("a %s schedule of an unreachable engine wakes the main head once", async (_name, schedule, state) => {
  const { root, profiles } = workspace();
  const bot = make(root, profiles.eeg, []);
  storeOf(bot).perform({ operation: "create", ...schedule, task: "Fixture: unreachable creator", request_id: "r" });
  fixture.sends.length = 0;
  const now = inTwoMinutes();
  bot.checkRoutines(now);
  await vi.waitFor(() => expect(woke("unreachable creator")).toEqual(["Claude"]));
  bot.checkRoutines(now);
  expect(woke("unreachable creator")).toHaveLength(1);
  expect(storeOf(bot).load()).toMatchObject([{ state, creatorEngine: "agy" }]);
});

it("a watch and a wait of an unreachable engine wake the main head", async () => {
  const { root, profiles } = workspace();
  const bot = make(root, profiles.eeg, []);
  const run = vi.spyOn(watch, "runWatch").mockResolvedValue({ exit: 1, output: "FAILED", timedOut: false, ranAt: Date.now() });
  fixture.sends.length = 0;
  try {
    await bot.routines.startWatch("w", parseRoutine("* * * * * Lost watch: !false")!, "false", "agy");
    await vi.waitFor(() => expect(woke("Lost watch")).toEqual(["Claude"]));
    if (bot.turn) bot.finishTurn(bot.turn, "done");
    storeOf(bot).perform({ operation: "create", kind: "wait", task: "Lost wait: !false", command: "false", cron: "* * * * *", until: new Date(Date.now() + 3_600_000).toISOString(), request_id: "w" });
    bot.checkRoutines(inTwoMinutes());
    await vi.waitFor(() => expect(woke("Lost wait")).toEqual(["Claude"]));
    await vi.waitFor(() => expect(storeOf(bot).load()).toMatchObject([{ state: "fired" }]));
  } finally { run.mockRestore(); }
});

it("a Claude schedule keeps waking Claude while the bot still reaches it", async () => {
  const { root, profiles } = workspace();
  const bot = make(root, profiles.eeg, []);
  bot.headsSettings.engines = ["claude", "codex"];
  bot.settings.switchEngine("codex");
  bot.ensureHead();
  const store = new ScheduledRoutineStore((bot.routines as any).scheduledStore.file, "claude");
  store.perform({ operation: "create", kind: "recurring", cron: "* * * * *", task: "Fixture: still Claude", request_id: "r" });
  fixture.sends.length = 0;
  bot.checkRoutines(inTwoMinutes());
  await vi.waitFor(() => expect(woke("still Claude")).toEqual(["Claude"]));
});

it("releases jobs already stuck claimed by an unreachable engine, without sending the claimed occurrence", () => {
  const { root, profiles } = workspace();
  const bot = make(root, profiles.eeg, []);
  const store = storeOf(bot);
  store.perform({ operation: "create", kind: "recurring", cron: "* * * * *", task: "Stuck recurring: x", request_id: "a" });
  store.perform({ operation: "create", kind: "once", at: new Date(Date.now() + 60_000).toISOString(), task: "Stuck once: x", request_id: "b" });
  const mine = new ScheduledRoutineStore(store.file, "claude");
  mine.perform({ operation: "create", kind: "recurring", cron: "* * * * *", task: "Uncertain Claude: x", request_id: "c" });
  const now = inTwoMinutes();
  for (const job of store.load()) store.claim(job.id, now);
  expect(store.load().map(job => job.state)).toEqual(["claimed", "claimed", "claimed"]);
  fixture.sends.length = 0;
  bot.checkRoutines(now);
  bot.checkRoutines(now);
  expect(woke("Stuck")).toHaveLength(0);
  expect(woke("Uncertain")).toHaveLength(0);
  // A claim whose engine is still reachable stays uncertain, as before.
  expect(store.load().map(job => job.state)).toEqual(["pending", "cancelled", "claimed"]);
  const notices = bot.snapshot().messages.filter(message => message.text.includes("Stuck once"));
  expect(notices).toHaveLength(1);
});

it("a hand-off answered only by updating a card still goes back to the head that asked", async () => {
  const { root, profiles } = workspace();
  const bot = make(root, profiles.eeg, []);
  bot.headsSettings.engines = ["claude", "codex"];
  fixture.sends.length = 0;
  bot.send("Start the card fixture");
  await vi.waitFor(() => expect(bot.turn?.sent).toBe(true));
  const first = bot.turn!;
  first.reply.text = '<show name="status" id="t">{"a":1}</show>\n<handoff to="codex" kind="task">Refresh the card</handoff>';
  bot.finishTurn(first, "done");
  await vi.waitFor(() => expect(bot.partners.get("codex")?.turn?.sent).toBe(true));
  const partner = bot.partners.get("codex")!;
  const asked = fixture.sends.filter(send => send.engine === "Claude").length;
  partner.turn!.reply.text = '<show name="status" id="t">{"a":2}</show>';
  partner.finishTurn(partner.turn!, "done");
  await vi.waitFor(() => expect(fixture.sends.filter(send => send.engine === "Claude").length).toBe(asked + 1));
});

it("release ends only a claim", () => {
  const { root, profiles } = workspace();
  const store = storeOf(make(root, profiles.eeg, []));
  store.perform({ operation: "create", kind: "recurring", cron: "* * * * *", task: "Pending: x", request_id: "a" });
  store.perform({ operation: "create", kind: "once", at: new Date(Date.now() + 60_000).toISOString(), task: "Fired: x", request_id: "b" });
  const [pending, once] = store.load();
  store.claim(once!.id, inTwoMinutes());
  store.didDispatch(once!.id, inTwoMinutes());
  const before = store.load();
  expect(before.map(job => job.state)).toEqual(["pending", "fired"]);
  expect([store.release(pending!.id), store.release(once!.id)]).toEqual([null, null]);
  expect(store.load()).toEqual(before);
});

it("a claimed wait of an unreachable engine stays claimed", () => {
  const { root, profiles } = workspace();
  const bot = make(root, profiles.eeg, []);
  const store = storeOf(bot);
  store.perform({ operation: "create", kind: "wait", task: "Claimed wait: !false", command: "false", cron: "* * * * *", until: new Date(Date.now() + 3_600_000).toISOString(), request_id: "w" });
  const [job] = store.load();
  expect(store.recordCheck(job!.id, job!.wait!, true)).toBe(true);
  bot.checkRoutines(inTwoMinutes());
  expect(store.load()).toMatchObject([{ state: "claimed" }]);
});

it("an agy-only bot leaves a claimed job with no creator engine alone", () => {
  const { root, profiles } = workspace();
  const bot = make(root, profiles.eeg, []);
  const store = new ScheduledRoutineStore((bot.routines as any).scheduledStore.file);
  store.perform({ operation: "create", kind: "recurring", cron: "* * * * *", task: "No creator: x", request_id: "a" });
  store.claim(store.load()[0]!.id, inTwoMinutes());
  bot.headsSettings.engines = ["agy"];
  bot.checkRoutines(inTwoMinutes());
  expect(store.load()).toMatchObject([{ state: "claimed" }]);
});

/** `bot`'s turn for `words`, once it reached the head, ended with `text`. */
async function reply(bot: Bot, words: string, text: string) {
  bot.send(words);
  await vi.waitFor(() => expect(bot.turn?.sent).toBe(true));
  bot.turn!.reply.text = text;
  bot.finishTurn(bot.turn!, "done");
}

it("a reply that only updates a card sends the other head its held-back message at once", async () => {
  const { root, profiles } = workspace();
  const bot = make(root, profiles.eeg, []);
  bot.headsSettings.engines = ["claude", "codex"];
  await reply(bot, "Show the card", '<show name="status" id="t">{"a":1}</show>');
  bot.send("Update the card");
  await vi.waitFor(() => expect(bot.turn?.sent).toBe(true));
  bot.makePartner("codex");
  fixture.sends.length = 0;
  bot.group.holdForClaim("Held for the other head", "held-1", "codex", "claude");
  bot.turn!.reply.text = '<show name="status" id="t">{"a":2}</show>';
  bot.finishTurn(bot.turn!, "done");
  await vi.waitFor(() => expect(woke("Held for the other head")).toEqual(["Codex"]));
});

it("a hand-off beside a card update is still handed over", async () => {
  const { root, profiles } = workspace();
  const bot = make(root, profiles.eeg, []);
  await reply(bot, "Show the card", '<show name="status" id="t">{"a":1}</show>');
  fixture.sends.length = 0;
  await reply(bot, "Update and hand over", '<show name="status" id="t">{"a":2}</show>\n<handoff to="codex" kind="task">Check the refreshed card</handoff>');
  await vi.waitFor(() => expect(woke("Check the refreshed card")).toEqual(["Codex"]));
});
