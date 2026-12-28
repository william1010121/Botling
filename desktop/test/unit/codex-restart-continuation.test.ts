import { afterEach, expect, it } from "vitest";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CoreHarness, MAIN } from "../core-harness";
import { ledgerRecords, tempDir, until } from "../helpers";
import { foreign } from "../helpers/typed-fakes";

const running: CoreHarness[] = [];
afterEach(async () => {
  for (const core of running.splice(0)) await core.kill("SIGKILL");
});

function fixture() {
  const dir = tempDir("codex-restart-continuation");
  const input = join(dir, "codex-input.jsonl");
  mkdirSync(join(dir, "main"));
  writeFileSync(join(dir, "main", "bot.json"), JSON.stringify({ engine: "codex", heads: { engines: ["codex"], answerWith: "codex" } }));
  const boot = (env: Record<string, string> = {}) => {
    const core = new CoreHarness(dir, {
      FAKE_CODEX_INPUT: input, FAKE_CODEX_THREAD_STATE: join(dir, "provider"),
      BOTLING_ROUTINE_TICK_MS: "0", BOTLING_UPDATE_PENDING: "0", BOTLING_IMPORT_FROM: "", BOTLING_QUIT_TIDY_MS: "0", ...env,
    });
    running.push(core);
    return core;
  };
  const calls = (): { kind: string; thread: string; text: string }[] => existsSync(input)
    ? readFileSync(input, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  const entry = () => JSON.parse(readFileSync(join(dir, "restart-continuation.json"), "utf8")).entries[0];
  return { dir, boot, calls, entry };
}

const send = (core: CoreHarness, text: string) => core.call({ type: "chat.send", botId: MAIN, text });
const finished = (core: CoreHarness, turnId: string) => until(
  () => core.of("turn.finished").map(({ event }) => event).find(event => event.type === "turn.finished" && event.turnId === turnId),
  { what: "turn result" },
);
async function startRestart(core: CoreHarness) {
  const { turnId } = await send(core, "/slow");
  await until(() => core.of("turn.steps").some(({ event }) => event.type === "turn.steps" && event.turnId === turnId && event.steps.some(step => step.title === "still working 0")),
    { what: "coordinator output from confirmed provider turn" });
  core.post({ botling: "prepareRestart", id: 900 });
  expect(await until(() => core.responses.get(foreign<string>(900)), { what: "restart checkpoint" })).toMatchObject({ ok: true });
}

it("resumes a confirmed Codex head turn in its original thread", async () => {
  const f = fixture();
  const a = f.boot();
  await startRestart(a);
  await a.kill();
  expect(f.entry()).toMatchObject({ engine: "codex", providerTurnId: expect.any(String) });
  expect(f.entry().blocked).toBeUndefined();
  const original = f.calls().find(call => call.kind === "coordinator-start")!.thread;
  const b = f.boot();
  const recovered = await until(() => b.of("turn.finished")[0], { what: "coordinator recovery result" });
  expect(recovered.event).toMatchObject({ status: "done" });
  expect(f.calls().filter(call => call.kind === "resume").map(call => call.thread)).toEqual([original]);
  expect(f.calls().filter(call => call.text.includes("explicitly approved restarting"))).toMatchObject([{ thread: original, kind: "turn" }]);
});

it.each(["interrupted turn", "worker-only checkpoint"])("wakes in a fresh session after refusing strict recovery (%s)", async (kind) => {
  const f = fixture();
  const a = f.boot();
  const prior = await send(a, "Earlier chat context");
  await finished(a, prior.turnId);
  await startRestart(a);
  await a.kill();

  const journalPath = join(f.dir, "restart-continuation.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  const entry = journal.entries[0];
  const mapping = join(f.dir, "codex-threads", entry.sessionId.toLowerCase());
  const original = readFileSync(mapping, "utf8").trim();
  writeFileSync(`${mapping}.managed`, JSON.stringify({ thread: original, tools: "obsolete tool signature" }));
  writeFileSync(join(f.dir, "main", "memory.md"), "Saved context from before the restart");
  if (kind === "worker-only checkpoint") {
    // A restart can have worker reconciliation to do even after the coordinator turn finished.
    entry.continue = false;
    delete entry.providerTurnId;
    entry.workers = [{ id: "worker", name: "worker", instructions: "Work interrupted by restart", run: 1, wasActive: true, reportPending: false }];
    writeFileSync(journalPath, JSON.stringify(journal));
  }

  const b = f.boot();
  const mappingError = "Mixed Codex conversation mapping unavailable; identity retained, no replacement or replay.";
  const failure = kind === "interrupted turn" ? mappingError : "Restart continuation stopped";
  const notices = async () => (await b.chat()).messages.filter((message: { text: string }) => message.text.includes(failure));
  await until(async () => (await notices()).length > 0, { what: "strict recovery refusal in chat" });
  expect(f.calls().filter(call => call.kind === "coordinator-start").map(call => call.thread)).toEqual([original]);
  expect(f.calls().filter(call => call.kind === "resume")).toEqual([]);

  const next = await send(b, "/say Message after refused recovery");
  expect(await finished(b, next.turnId)).toMatchObject({ status: "done", text: "Message after refused recovery" });
  const starts = f.calls().filter(call => call.kind === "coordinator-start");
  expect(starts).toHaveLength(2);
  const fresh = starts[1]!.thread;
  expect(fresh).not.toBe(original);
  const sent = f.calls().filter(call => call.kind === "turn" && call.thread === fresh);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.text).toContain("Message after refused recovery");
  expect(sent[0]!.text).toContain("Saved context from before the restart");
  expect(sent[0]!.text).toContain("Earlier chat context");
  expect(readFileSync(mapping, "utf8").trim()).toBe(original);
  expect(await notices()).toHaveLength(1);
  if (failure !== mappingError) expect(JSON.stringify(await b.chat())).not.toContain(mappingError);
});

// 2026-12-15 (head-events.ts onExit): the restart's strict resume passed the mapping check, the head started, and then Codex
// refused `thread/resume`. The recovery stayed on, so every later message strict-resumed the same refused thread and failed.
// The refusal ends the recovery as a refused mapping does: said in the chat, nothing replayed, the next message wakes a fresh session.
it("ends the recovery when Codex refuses the strict resume after the head started", async () => {
  const f = fixture();
  const a = f.boot();
  const prior = await send(a, "Earlier chat context");
  await finished(a, prior.turnId);
  await startRestart(a);
  await a.kill();
  const original = f.calls().find(call => call.kind === "coordinator-start")!.thread;
  writeFileSync(join(f.dir, "main", "memory.md"), "Saved context from before the restart");

  const b = f.boot({ FAKE_CODEX_FORGET: "1" });
  const refusal = `no rollout found for thread id ${original}`;
  await until(async () => JSON.stringify(await b.chat()).includes(refusal), { what: "refused strict resume in chat" });
  expect(f.calls().filter(call => call.kind === "coordinator-start").map(call => call.thread)).toEqual([original]);

  const next = await send(b, "/say Message after refused resume");
  expect(await finished(b, next.turnId)).toMatchObject({ status: "done", text: "Message after refused resume" });
  const starts = f.calls().filter(call => call.kind === "coordinator-start");
  expect(starts).toHaveLength(2);
  const fresh = starts[1]!.thread;
  expect(fresh).not.toBe(original);
  const sent = f.calls().filter(call => call.kind === "turn" && call.thread === fresh);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.text).toContain("Message after refused resume");
  expect(sent[0]!.text).toContain("Saved context from before the restart");
  expect(f.calls().filter(call => call.text.includes("explicitly approved restarting"))).toEqual([]);
  expect(JSON.stringify(await b.chat()).split(refusal)).toHaveLength(2);
});

it.each(["/holdtool", "/holdapproval"])("isolates an unsafe worker (%s) and continues the head and queue exactly once", async (task) => {
  const f = fixture();
  const a = f.boot();
  await send(a, "/worker completed evidence");
  const completed = await until(() => ledgerRecords(f.dir).find(r => r.instructions === "completed evidence" && r.report.state === "acknowledged"),
    { what: "completed worker checkpoint" });
  const handoff = await send(a, `/worker ${task}`);
  await finished(a, handoff.turnId);
  const worker = await until(() => ledgerRecords(f.dir).find(r => r.instructions === task && r.conversationId),
    { what: "worker with a provider thread" });
  if (task === "/holdtool") {
    await until(() => {
      const path = join(f.dir, "provider", `${worker.conversationId}.json`);
      return existsSync(path) && readFileSync(path, "utf8").includes('"type":"commandExecution"');
    }, { what: "unfinished worker tool" });
  } else {
    await until(async () => {
      const chat = JSON.stringify(await a.chat());
      return chat.includes("Allow once") && chat.includes("restart-worker-approval");
    }, { what: "worker approval card" });
  }
  await startRestart(a);
  const queued = await send(a, "queued after restart");
  await a.kill();
  expect(f.entry().blocked).toBeUndefined();
  expect(ledgerRecords(f.dir).find(r => r.id === worker.id)).toMatchObject({ status: "interrupted", interruptedBy: "restart", run: 1 });
  const b = f.boot();
  expect(await finished(b, queued.turnId)).toMatchObject({ status: "done", text: expect.stringContaining("queued after restart") });
  const isInterruptedReport = (call: ReturnType<typeof f.calls>[number]) =>
    call.kind === "turn" && call.text.includes(worker.id) && call.text.includes("interrupted by the restart");
  await until(() => f.calls().find(isInterruptedReport), { what: "the head receives the interrupted worker report" });
  const inputs = f.calls();
  expect(inputs.filter(call => call.kind === "turn" && call.text.includes("explicitly approved restarting"))).toHaveLength(1);
  expect(inputs.filter(call => call.kind === "turn" && call.text.split("\n\n").includes("queued after restart"))).toHaveLength(1);
  expect(inputs.filter(isInterruptedReport)).toHaveLength(1);
  expect(inputs.filter(call => [worker.conversationId, completed.conversationId].includes(call.thread) && call.kind === "worker")).toHaveLength(2);
});

/** Rewrites one record of the member's worker ledger (the core is down), as a later load would have left it. */
function editLedger(dir: string, id: string, edit: (record: any) => void) {
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    if (!name.endsWith("worker-ledger.json")) continue;
    const ledger = JSON.parse(readFileSync(join(dir, name), "utf8"));
    const record = ledger.records.find((r: any) => r.id === id);
    if (!record) continue;
    edit(record);
    writeFileSync(join(dir, name), JSON.stringify(ledger));
  }
}
const owes = (text: string) => (record: any) => {
  record.report = { state: "pending", text, status: "done", attempts: 0 };
  record.engineData.outlivedWait = true;
};

/** A Codex head that handed work to a Claude app worker (its own process), with that worker at work. */
async function withClaudeWorker(f: ReturnType<typeof fixture>) {
  const a = f.boot();
  const prior = await send(a, "Earlier chat context");
  await finished(a, prior.turnId);
  const handoff = await send(a, "/claude-worker /slow");
  await finished(a, handoff.turnId);
  const worker = await until(() => ledgerRecords(f.dir).find(r => r.engine === "claude" && r.status === "running" && r.conversationId),
    { what: "Claude worker at work" });
  writeFileSync(join(f.dir, "main", "memory.md"), "Saved context from before the restart");
  return { a, worker };
}
async function prepare(core: CoreHarness) {
  core.post({ botling: "prepareRestart", id: 900 });
  expect(await until(() => core.responses.get(foreign<string>(900)), { what: "restart checkpoint" })).toMatchObject({ ok: true });
  await core.kill();
}
function changeToolList(f: ReturnType<typeof fixture>) {
  const mapping = join(f.dir, "codex-threads", f.entry().sessionId.toLowerCase());
  const thread = readFileSync(mapping, "utf8").trim();
  writeFileSync(`${mapping}.managed`, JSON.stringify({ thread, tools: "obsolete tool signature" }));
  return thread;
}
const PAUSED = /Restart continuation|重啟後沒有自動接續|Mixed Codex/;

// 2026-12-27: a build removed four browser tools; an idle Codex head with only a Claude worker interrupted was paused.
it.each(["interrupted worker", "held report"])("continues in a new thread when the tool list changed and the old one holds no work (%s)", async (kind) => {
  const f = fixture();
  const { a, worker } = await withClaudeWorker(f);
  await prepare(a);
  expect(f.entry()).toMatchObject({ continue: false });
  const original = changeToolList(f);
  if (kind === "held report") editLedger(f.dir, worker.id, owes("HELD-REPORT evidence"));

  const b = f.boot();
  await until(() => ["dispatched", "blocked"].includes(f.entry().state), { what: "restart recovery" });
  expect(f.entry().state).toBe("dispatched");
  const starts = () => f.calls().filter(call => call.kind === "coordinator-start").map(call => call.thread);
  await until(() => starts().length === 2, { what: "the new coordinator thread" });
  const fresh = starts()[1]!;
  expect(fresh).not.toBe(original);
  const held = () => f.calls().filter(call => call.text.includes("HELD-REPORT evidence"));
  if (kind === "held report") {
    await until(() => held().length, { what: "the held report" });
    await until(() => ledgerRecords(f.dir).find(r => r.id === worker.id)?.report.state === "acknowledged", { what: "the report settled" });
  }

  // The app's own turn (the note, or the held report) is over, so the message gets one of its own.
  await until(() => b.of("turn.finished")[0], { what: "the app's own turn" });
  const next = await send(b, "/say Message after the restart");
  expect(await finished(b, next.turnId)).toMatchObject({ status: "done", text: "Message after the restart" });
  const sent = f.calls().filter(call => call.thread === fresh && call.text.includes("Message after the restart"));
  expect(sent).toHaveLength(1);
  if (kind === "held report") {
    expect(sent[0]!.text).toContain("Saved context from before the restart");
    expect(sent[0]!.text).toContain("Earlier chat context");
  }
  expect(starts()).toHaveLength(2);
  expect(JSON.stringify(await b.chat())).not.toMatch(PAUSED);
  expect(f.calls().filter(call => call.kind === "resume")).toEqual([]);
  // The message's own briefing quotes the recent chat, where the head's reply to the report now stands.
  if (kind === "held report") expect(held().filter(call => !call.text.includes("Message after the restart"))).toHaveLength(1);
  // An interrupted Claude worker of a Codex head is not announced (bot/restart.ts `claudeWorkers`): a gap apart from this.
  // Told once, in the new thread's first turn, which carries the wake briefing.
  else {
    const told = f.calls().filter(call => call.text.includes(worker.id) && call.text.includes("interrupted by the restart"));
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ thread: fresh, kind: "turn" });
    expect(told[0]!.text).toContain("Saved context from before the restart");
    expect(f.calls().find(call => call.thread === fresh && call.kind === "turn")).toEqual(told[0]);
  }
  if (kind === "held report") expect(f.calls().filter(call => call.text.includes("App worker task IDs interrupted by the restart"))).toEqual([]);
});

/** Its run was over before the restart: nothing of it is interrupted. */
const over = (record: any) => {
  record.status = "done"; delete record.interruptedBy; delete record.recovery;
  record.report = { state: "acknowledged", text: "seen", status: "done", attempts: 1 };
};

it.each(["codex", "claude"])("shows an idle Codex head the report a finished %s worker still owes, once and without a message", async (engine) => {
  const f = fixture();
  const { a, worker } = await withClaudeWorker(f);
  const handoff = await send(a, "/worker finished evidence");
  await finished(a, handoff.turnId);
  const codex = await until(() => ledgerRecords(f.dir).find(r => r.engine === "codex" && r.report.state === "acknowledged"), { what: "finished Codex worker" });
  await prepare(a);
  expect(f.entry()).toMatchObject({ continue: false });
  editLedger(f.dir, worker.id, over);
  const owing = engine === "codex" ? codex.id : worker.id;
  editLedger(f.dir, owing, owes("HELD-REPORT evidence"));
  const original = f.calls().find(call => call.kind === "coordinator-start")!.thread;

  const b = f.boot();
  const held = () => f.calls().filter(call => call.text.includes("HELD-REPORT evidence"));
  await until(() => held().length, { what: "the held report" });
  await until(() => ledgerRecords(f.dir).find(r => r.id === owing)?.report.state === "acknowledged", { what: "the report settled" });
  await until(() => b.of("turn.finished")[0], { what: "the report's turn" });
  const next = await send(b, "/say Message after the restart");
  expect(await finished(b, next.turnId)).toMatchObject({ status: "done", text: "Message after the restart" });
  expect(held()).toMatchObject([{ thread: original, kind: "turn" }]);
  expect(f.calls().filter(call => call.kind === "coordinator-start")).toHaveLength(1);
  expect(JSON.stringify(await b.chat())).not.toMatch(PAUSED);
});

it.each(["idle", "own turn cut off"])("tells a Codex head once of its Claude worker the restart cut off, tool list unchanged (%s)", async (kind) => {
  const f = fixture();
  const { a, worker } = await withClaudeWorker(f);
  if (kind === "idle") await prepare(a);
  else { await startRestart(a); await a.kill(); }
  const original = f.calls().find(call => call.kind === "coordinator-start")!.thread;

  const b = f.boot();
  const told = () => f.calls().filter(call => call.text.includes(worker.id) && call.text.includes("interrupted by the restart"));
  await until(() => told().length, { what: "the head hears of the interrupted Claude worker" });
  await until(() => b.of("turn.finished")[0], { what: "the head goes on" });
  // A later message has its own turn: whatever the restart queued has been sent by then.
  const next = await send(b, "/say Message after the restart");
  expect(await finished(b, next.turnId)).toMatchObject({ status: "done", text: "Message after the restart" });
  expect(told()).toHaveLength(1);
  expect(told()[0]).toMatchObject({ thread: original, kind: "turn" });
  expect(told()[0]!.text).toContain("app_send_message");
  expect(f.calls().filter(call => call.text.includes("explicitly approved restarting"))).toHaveLength(kind === "idle" ? 0 : 1);
  expect(f.calls().filter(call => call.kind === "coordinator-start")).toHaveLength(1);
  expect(JSON.stringify(await b.chat())).not.toMatch(PAUSED);
});

it.each(["Codex worker at work", "Codex worker mid-tool", "Codex worker owing a report", "own turn cut off", "missing thread mapping"])("still refuses a changed tool list while the old thread holds work, or with no thread mapped (%s)", async (kind) => {
  const f = fixture();
  const { a, worker } = await withClaudeWorker(f);
  let codex: { id: string } | undefined;
  if (kind !== "own turn cut off" && kind !== "missing thread mapping") {
    const task = kind === "Codex worker at work" ? "/slowworker" : kind === "Codex worker mid-tool" ? "/holdtool" : "finished evidence";
    const handoff = await send(a, `/worker ${task}`);
    await finished(a, handoff.turnId);
    codex = await until(() => ledgerRecords(f.dir).find(r => r.engine === "codex" && r.conversationId
      && (kind === "Codex worker owing a report" ? r.report.state === "acknowledged" : r.status === "running")), { what: "Codex worker" });
    if (kind === "Codex worker mid-tool") await until(() => {
      const path = join(f.dir, "provider", `${(codex as any).conversationId}.json`);
      return existsSync(path) && readFileSync(path, "utf8").includes('"type":"commandExecution"');
    }, { what: "unfinished worker tool" });
    await prepare(a);
  } else if (kind === "missing thread mapping") {
    await prepare(a);
  } else {
    await startRestart(a);
    await a.kill();
  }
  const original = changeToolList(f);
  if (kind === "missing thread mapping") rmSync(join(f.dir, "codex-threads", f.entry().sessionId.toLowerCase()));
  editLedger(f.dir, worker.id, owes("HELD-REPORT evidence"));
  if (kind === "Codex worker owing a report") editLedger(f.dir, codex!.id, owes("CODEX-REPORT evidence"));
  const before = f.calls().length;

  const b = f.boot();
  await until(async () => PAUSED.test(JSON.stringify(await b.chat())), { what: "refusal in chat" });
  expect(f.calls().slice(before)).toEqual([]);
  expect(f.calls().filter(call => call.kind === "coordinator-start").map(call => call.thread)).toEqual([original]);
});
