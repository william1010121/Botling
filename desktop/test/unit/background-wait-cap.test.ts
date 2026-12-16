// No background wait of a Botling-run bot head outlasts 50 minutes: the 1-hour prompt cache would be cold when the
// notification wakes the model (session dd51206a, 2026-11-17: Bash run_in_background with timeout 3 700 000 ms, next
// model call 1.01 h later). A PreToolUse hook rewrites the timeout (`updatedInput`) and tells the model, so it re-arms
// the wait if it is still needed. An app-managed worker may not wait in the background over 10 minutes at all
// (2026-12-16, the user, after a cv-compress worker sat 34 min on "Poll job 3649 until it finishes"): the same hook
// denies it and tells the worker to hand the wait back to its coordinator's watch.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { BACKGROUND_CAP_HOOK, BACKGROUND_WAIT_CAP_MS, WORKER_BACKGROUND_LIMIT_MS, WORKER_WAIT_DENIED, backgroundCapDecision, workerBackgroundDecision } from "../../src/core/agent/background-cap";
import { until } from "../helpers";
import { ClaudeHead, type HeadConfig } from "../../src/core/agent/head";

const pre = (tool_name: string, tool_input: Record<string, unknown>) => ({ hook_event_name: "PreToolUse", tool_name, tool_input });
const out = (decision: any) => decision.hookSpecificOutput;

describe("backgroundCapDecision", () => {
  it("is 50 minutes", () => expect(BACKGROUND_WAIT_CAP_MS).toBe(3_000_000));
  it("caps a background Bash wait of 3 700 000 ms (the real case) and keeps every other field", () => {
    const input = { command: "until [ -z \"$(lsof | grep x)\" ]; do sleep 30; done", description: "wait", timeout: 3_700_000, run_in_background: true };
    const o = out(backgroundCapDecision(pre("Bash", input)));
    expect(o.hookEventName).toBe("PreToolUse");
    expect(o.updatedInput).toEqual({ ...input, timeout: 3_000_000 });
    expect(o.permissionDecision).toBeUndefined(); // the normal permission flow still decides
    expect(o.additionalContext).toMatch(/50 minutes/);
    expect(o.additionalContext).toMatch(/3700000/);
    expect(o.additionalContext).toMatch(/again|re-?arm/i);
  });
  it("caps a Monitor deadline, but not a persistent monitor, which has none", () => {
    expect(out(backgroundCapDecision(pre("Monitor", { command: "tail -f x", timeout_ms: 3_600_000 }))).updatedInput).toMatchObject({ command: "tail -f x", timeout_ms: 3_000_000 });
    expect(backgroundCapDecision(pre("Monitor", { command: "tail -f x", timeout_ms: 3_600_000, persistent: true }))).toEqual({});
  });
  it("leaves alone what is already within 50 minutes, a foreground Bash call, a missing or odd timeout, and other tools", () => {
    expect(backgroundCapDecision(pre("Bash", { command: "x", timeout: 3_000_000, run_in_background: true }))).toEqual({});
    expect(backgroundCapDecision(pre("Bash", { command: "x", timeout: 600_000, run_in_background: true }))).toEqual({});
    expect(backgroundCapDecision(pre("Bash", { command: "x", timeout: 9_000_000 }))).toEqual({});
    expect(backgroundCapDecision(pre("Bash", { command: "x", run_in_background: true }))).toEqual({});
    expect(backgroundCapDecision(pre("Bash", { command: "x", timeout: "soon", run_in_background: true }))).toEqual({});
    expect(backgroundCapDecision(pre("Bash", null as any))).toEqual({});
    expect(backgroundCapDecision(pre("Read", { timeout: 9_000_000, run_in_background: true }))).toEqual({});
    expect(backgroundCapDecision({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { timeout: 9_000_000, run_in_background: true } })).toEqual({});
    expect(backgroundCapDecision(undefined)).toEqual({});
  });
  it("caps the string forms the CLI's schemas also accept (\"true\", \"3700000\")", () => {
    expect(out(backgroundCapDecision(pre("Bash", { command: "x", timeout: "3700000", run_in_background: "true" }))).updatedInput).toEqual({ command: "x", timeout: 3_000_000, run_in_background: "true" });
    expect(out(backgroundCapDecision(pre("Bash", { command: "x", timeout: 3_700_000, run_in_background: "true" }))).updatedInput.timeout).toBe(3_000_000);
    expect(backgroundCapDecision(pre("Monitor", { command: "x", timeout_ms: "3700000", persistent: "true" }))).toEqual({});
    expect(backgroundCapDecision(pre("Bash", { command: "x", timeout: "600000", run_in_background: "true" }))).toEqual({});
    expect(backgroundCapDecision(pre("Bash", { command: "x", timeout: "3700000", run_in_background: "false" }))).toEqual({});
  });
  it("does not follow a prototype key as a value (own properties only)", () => {
    const input = Object.create({ timeout: 9_000_000, run_in_background: true });
    expect(backgroundCapDecision(pre("Bash", input))).toEqual({});
  });
});

describe("workerBackgroundDecision (an app-managed worker)", () => {
  const denied = (decision: Record<string, unknown>) => (decision.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision === "deny";
  // The real case: a poll loop started in the background with no timeout (the CLI's 30 minutes).
  const poll = { command: "while squeue -j 3649 | grep -q 3649; do sleep 60; done", description: "Poll job 3649 until it finishes", run_in_background: true };
  it("is 10 minutes", () => expect(WORKER_BACKGROUND_LIMIT_MS).toBe(600_000));
  it("denies a long background poll and tells the worker to hand the wait back to its coordinator's watch", () => {
    const o = out(workerBackgroundDecision(pre("Bash", poll)));
    expect(o).toEqual({ hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: WORKER_WAIT_DENIED });
    expect(o.updatedInput).toBeUndefined();
    for (const part of ["10 minutes", "wait hand-back", "check command", "bot's folder", "network allowed", "done and failed", "next step", "resumes you in this session", "timeout ≤ 600000", "Do not poll in a loop."]) expect(WORKER_WAIT_DENIED).toContain(part);
  });
  it("allows a background command of 10 minutes or less (a build, a short test), and denies one over 10 minutes, unset or unreadable", () => {
    for (const timeout of [1, 300_000, 600_000, "600000", " 600000 "]) expect(workerBackgroundDecision(pre("Bash", { ...poll, timeout })), String(timeout)).toEqual({});
    for (const timeout of [600_001, "600001", 3_000_000, 3_700_000, "soon", null, Number.NaN]) expect(denied(workerBackgroundDecision(pre("Bash", { ...poll, timeout }))), String(timeout)).toBe(true);
    expect(denied(workerBackgroundDecision(pre("Bash", poll)))).toBe(true);
    expect(denied(workerBackgroundDecision(pre("Bash", { ...poll, run_in_background: "true" })))).toBe(true);
  });
  it("treats a Monitor the same way (a persistent one has no deadline: denied)", () => {
    expect(workerBackgroundDecision(pre("Monitor", { command: "tail -f x", timeout_ms: 600_000 }))).toEqual({});
    expect(denied(workerBackgroundDecision(pre("Monitor", { command: "tail -f x", timeout_ms: 600_001 })))).toBe(true);
    expect(denied(workerBackgroundDecision(pre("Monitor", { command: "tail -f x" })))).toBe(true);
    expect(denied(workerBackgroundDecision(pre("Monitor", { command: "tail -f x", timeout_ms: 60_000, persistent: true })))).toBe(true);
  });
  it("leaves a foreground Bash call, other tools and other events alone", () => {
    expect(workerBackgroundDecision(pre("Bash", { command: "make test", timeout: 600_000 }))).toEqual({});
    expect(workerBackgroundDecision(pre("Bash", { ...poll, run_in_background: false }))).toEqual({});
    expect(workerBackgroundDecision(pre("Read", { timeout: 9_000_000, run_in_background: true }))).toEqual({});
    expect(workerBackgroundDecision({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: poll })).toEqual({});
    expect(workerBackgroundDecision(pre("Bash", Object.create(poll)))).toEqual({});
    expect(workerBackgroundDecision(undefined)).toEqual({});
  });
});

describe("the hook on a Claude session", () => {
  const base: HeadConfig = { command: "claude", cwd: "/tmp", sessionId: "s", resume: false, allowedTools: ["Read", "Bash"] };
  function transport(config: Partial<HeadConfig>) {
    const writes: any[] = [];
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    child.stdin.on("data", (chunk) => { for (const line of String(chunk).split("\n").filter(Boolean)) writes.push(JSON.parse(line)); });
    const head = new ClaudeHead({ ...base, ...config }, { onItem() {}, onExit() {} },
      { platform: "test", verified: true, spawn: () => ({ pid: 1, child, terminate: async () => ({ killed: [], forced: false }) }) } as any);
    head.start();
    return { writes, receive: (value: unknown) => child.stdout.write(JSON.stringify(value) + "\n"), answered: (id: string) => until(() => writes.find((w) => w.response?.request_id === id), { what: `the hook answer ${id}` }) };
  }
  it("is registered for Bash and Monitor in the initialize of every non-harmless session, and answers with the capped input", async () => {
    for (const config of [{}, { siteToolsGuard: { folder: "/tmp/tools" } }, { allowedTools: ["Read"] }]) {
      const t = transport(config);
      const hooks = t.writes[0].request.hooks.PreToolUse as any[];
      expect(hooks.find((h) => h.hookCallbackIds?.includes(BACKGROUND_CAP_HOOK))).toMatchObject({ matcher: "^(Bash|Monitor)$" });
      t.receive({ type: "control_request", request_id: "h1", request: { subtype: "hook_callback", callback_id: BACKGROUND_CAP_HOOK, input: pre("Bash", { command: "w", timeout: 3_700_000, run_in_background: true }) } });
      const answer = (await t.answered("h1")).response.response;
      expect(answer.hookSpecificOutput.updatedInput.timeout).toBe(3_000_000);
    }
  });
  // The bug (2026-12-16): a worker's session answered a background poll with no timeout with `{}`, so the poll ran and the
  // worker's row sat on "Waiting for background command" for 34 minutes. A worker's session (`workerBackground`, set by
  // claudeWorkerLaunch: claude-workers.test.ts) denies it; a bot head's still only caps a wait at 50 minutes.
  it("denies a worker's long background poll, lets its 10-minute command run, and only caps a head's wait", async () => {
    const worker = transport({ workerBackground: true });
    const ask = (t: ReturnType<typeof transport>, id: string, input: Record<string, unknown>) => {
      t.receive({ type: "control_request", request_id: id, request: { subtype: "hook_callback", callback_id: BACKGROUND_CAP_HOOK, input: pre("Bash", input) } });
      return t.answered(id).then((answer) => answer.response.response);
    };
    const poll = { command: "while squeue -j 3649 | grep -q 3649; do sleep 60; done", description: "Poll job 3649 until it finishes", run_in_background: true };
    expect((await ask(worker, "w1", poll)).hookSpecificOutput).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: WORKER_WAIT_DENIED });
    expect((await ask(worker, "w2", { ...poll, timeout: 3_700_000 })).hookSpecificOutput).toMatchObject({ permissionDecision: "deny" });
    expect(await ask(worker, "w3", { command: "npm run build", run_in_background: true, timeout: 600_000 })).toEqual({});
    const head = transport({});
    expect(await ask(head, "h1", poll)).toEqual({});
    expect((await ask(head, "h2", { ...poll, timeout: 3_700_000 })).hookSpecificOutput).toMatchObject({ updatedInput: { timeout: 3_000_000 } });
    expect((await ask(head, "h3", { ...poll, timeout: 3_700_000 })).hookSpecificOutput.permissionDecision).toBeUndefined();
  });
  it("is not registered for a harmless (test) session", () => {
    const t = transport({ harmless: true });
    expect(JSON.stringify(t.writes[0]?.request?.hooks ?? {})).not.toContain(BACKGROUND_CAP_HOOK);
  });
});
