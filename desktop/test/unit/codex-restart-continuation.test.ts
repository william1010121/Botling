import { afterEach, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CoreHarness, MAIN } from "../core-harness";
import { ledgerRecords, tempDir, until } from "../helpers";

const running: CoreHarness[] = [];
afterEach(async () => {
  for (const core of running.splice(0)) await core.kill("SIGKILL");
});

function fixture() {
  const dir = tempDir("codex-restart-continuation");
  const input = join(dir, "codex-input.jsonl");
  mkdirSync(join(dir, "main"));
  writeFileSync(join(dir, "main", "bot.json"), JSON.stringify({ engine: "codex", heads: { engines: ["codex"], answerWith: "codex" } }));
  const boot = () => {
    const core = new CoreHarness(dir, {
      FAKE_CODEX_INPUT: input, FAKE_CODEX_THREAD_STATE: join(dir, "provider"),
      BOTLING_ROUTINE_TICK_MS: "0", BOTLING_UPDATE_PENDING: "0", BOTLING_IMPORT_FROM: "", BOTLING_QUIT_TIDY_MS: "0",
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
  expect(await until(() => core.responses.get(900 as unknown as string), { what: "restart checkpoint" })).toMatchObject({ ok: true });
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
