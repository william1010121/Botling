import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { BACKGROUND_HOLDS_MS } from "../../src/core/agent/claude-worker-proc";
import { ClaudeWorkers } from "../../src/core/agent/claude-workers";
import { ClaudeHead, type HeadConfig, type HeadExit, type HeadHandlers } from "../../src/core/agent/head";
import type { CodexItem } from "../../src/core/agent/codex";
import { isPlainObject, UnifiedMcpAggregator } from "../../src/core/agent/mcp-aggregator";
import type { StreamItem } from "../../src/core/agent/stream";
import { T3ClaudeHead } from "../../src/core/agent/t3-bridge/claude-head";
import { loadT3Providers } from "../../src/core/agent/t3-bridge/loader";
import { T3BridgeRuntime } from "../../src/core/agent/t3-bridge/runtime";
import { groupAlive, groupMembers } from "../../src/core/process/kill-tree";
import { ProcessLedger } from "../../src/core/process/ledger";
import { processTreeAdapter, type ManagedProcess } from "../../src/core/process/tree";
import type { ClaudeSdkUserMessage } from "../../vendor/t3/t3-providers";
import { alive, tempDir, until } from "../helpers";

type Route = "legacy" | "hosted" | "hosted-app-mcp" | "kit" | "kit-no-mcp";
type WireEvent = { event: string; pid: number; session?: string; resumed?: boolean; content?: string; behavior?: string };
const wire = join(__dirname, "../fixtures/claude-finish-wire.mjs");
const traceEnabled = process.env.CLAUDE_FINISH_FIXTURE_TRACE === "1";
const posixTest = it.skipIf(process.platform === "win32");

async function fixture(route: Route) {
  vi.stubEnv("BOTLING_CLAUDE_V2_SDK_MCP", route.startsWith("kit") ? "1" : "0");
  const cwd = tempDir("claude-finish");
  const logfile = join(cwd, "lifecycle.jsonl");
  const gate = join(cwd, "release-background");
  const aggregator = new UnifiedMcpAggregator();
  const runtime = new T3BridgeRuntime({ stateDir: join(cwd, "t3") });
  await aggregator.start();
  const config: HeadConfig = {
    cwd, command: process.execPath, prefixArgs: [wire], sessionId: randomUUID(), resume: false,
    engineLayer: true, allowedTools: [], model: "haiku", askPermission: true,
    appMcp: { server: "botling", tools: [{ name: "app_notify_owner", description: "synthetic owner", inputSchema: { type: "object" } }] },
  };
  const events = (): WireEvent[] => existsSync(logfile) ? readFileSync(logfile, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  const observed = (event: string) => events().find(item => item.event === event);
  const release = () => { if (!existsSync(gate)) writeFileSync(gate, "fixture done", { flag: "wx" }); };
  return {
    cwd, config, events, observed, release,
    head(settings: HeadConfig, handlers: HeadHandlers, worker = false) {
      return route === "legacy" ? new ClaudeHead(settings, handlers) : new T3ClaudeHead(settings, handlers, {
        ensureMcpAggregator: async () => aggregator, ensureT3Runtime: () => runtime,
      }, worker);
    },
    async dispose(label: string) {
      if (traceEnabled) console.info(JSON.stringify({ label, route, events: events() }));
      await Promise.all([aggregator.close(), runtime.dispose()]);
      vi.unstubAllEnvs();
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

posixTest.each(["legacy", "hosted", "hosted-app-mcp", "kit", "kit-no-mcp"] as const)("finishes with a real owned background group (%s)", async route => {
  const run = await fixture(route);
  const ledgerPath = join(run.cwd, "processes.json");
  const ledger = new ProcessLedger(ledgerPath);
  const items: StreamItem[] = [];
  const exits: HeadExit[] = [];
  const config = route === "hosted" || route === "kit-no-mcp" ? { ...run.config, harmless: true, appMcp: null } : run.config;
  const head = run.head(config, {
    onItem: item => items.push(item), onProcessStarted: pid => ledger.record(pid),
    onExit: exit => { ledger.forget(head.pid); exits.push(exit); },
  });
  try {
    head.start();
    if (route === "legacy") ledger.record(head.pid); // The raw legacy head exposes its pid synchronously.
    head.send("initial fixture", randomUUID());
    await until(() => items.some(item => item.kind === "result" && item.text === "initial report"), { what: "initial head result" });
    const leaf = await until(() => run.observed("leaf-ready"), { what: "same-group child ready" });
    const leader = head.pid;
    expect(groupMembers(leader)).toContain(leaf.pid);
    expect(items).toContainEqual(expect.objectContaining({ kind: "backgroundStarted", id: "drain-task" }));
    if (route.startsWith("kit")) head.send("steer racing finish", randomUUID(), [], { now: true });
    head.finish();
    head.finish();
    await until(() => run.observed("stdin-eof"), { what: "wire EOF" });
    if (route.startsWith("kit")) head.send("steer after EOF", randomUUID(), [], { now: true });
    expect(head.gone()).toBe(false);
    expect(groupAlive(leader)).toBe(true);
    expect(exits).toEqual([]);
    expect(JSON.parse(readFileSync(ledgerPath, "utf8"))).toEqual([expect.objectContaining({ pgid: leader })]);
    run.release();
    await head.exited;
    expect(head.gone()).toBe(true);
    expect(alive(leaf.pid)).toBe(false);
    expect(groupAlive(leader)).toBe(false);
    expect(exits).toEqual([expect.objectContaining({ expected: true })]);
    expect(JSON.parse(readFileSync(ledgerPath, "utf8"))).toEqual([]);
    const projectedResults = items.filter(item => item.kind === "result").map(item => item.text);
    if (traceEnabled) console.info(JSON.stringify({ route, projectedResults, exits }));
    expect(projectedResults).toEqual(route !== "hosted-app-mcp" ? ["initial report", "drained final"] : ["initial report"]);
    expect(exits[0]!.stderr).toBe(route === "hosted-app-mcp" ? "Claude t3 startup or transport failed." : "");
    expect(items.filter(item => item.kind === "subagentEnded" && item.id === "drain-task")).toHaveLength(1);
    expect(items.filter(item => item.kind === "delta" && item.text === "drained output")).toHaveLength(1);
    expect(items.some(item => item.kind === "permission" || item.kind === "delta" && item.text === "aborted output")).toBe(false);
    expect(run.observed("leader-drained")).toBeDefined();
    expect(run.observed("leader-sigterm")).toBeUndefined();
    expect(run.observed("leaf-sigterm")).toBeUndefined();
    expect(run.events().filter(event => event.event === "stdin-eof")).toHaveLength(1);
    expect(run.events().filter(event => event.event === "prompt").map(event => event.content)).toEqual(["initial fixture"]);
  } finally { run.release(); await head.terminate(); await run.dispose("head-finish"); }
}, 15_000);

posixTest.each([false, true])("keeps an unoffered Kit prompt off the wire when finish races opening (spawned: %s)", async spawned => {
  const run = await fixture("kit");
  const exits: HeadExit[] = [];
  const head = run.head({ ...run.config, env: { CLAUDE_FINISH_HOLD_BOOT: "1" } }, {
    onItem() {}, onExit: exit => exits.push(exit),
  });
  try {
    head.start();
    head.send("must never be offered", randomUUID());
    if (spawned) await until(() => run.observed("initialize"), { what: "the SDK query spawned but has no startup ACK" });
    head.finish();
    head.finish();
    head.send("must never steer", randomUUID(), [], { now: true });
    await head.exited;
    expect(run.events().filter(event => event.event === "leader-open")).toHaveLength(spawned ? 1 : 0);
    expect(run.observed("prompt")).toBeUndefined();
    expect(run.observed("stdin-eof")).toBeUndefined();
    expect(head.gone()).toBe(true);
    expect(exits).toEqual([expect.objectContaining({ expected: true })]);
  } finally { await head.terminate(); await run.dispose("head-open-finish-race"); }
}, 15_000);

posixTest.each([
  { name: "Stop wins before EOF", crashes: false, expectEof: false },
  { name: "Stop interrupts after EOF", crashes: false, expectEof: true },
  { name: "stream fails after EOF", crashes: true, expectEof: true },
])("retains the owned group when $name", async ({ crashes, expectEof }) => {
  const run = await fixture("kit");
  const items: StreamItem[] = [];
  const exits: HeadExit[] = [];
  const head = run.head({ ...run.config, env: crashes ? { CLAUDE_FINISH_LEADER_FIRST: "1", CLAUDE_FINISH_DRAIN_FAILURE: "1" } : {} }, {
    onItem: item => items.push(item), onExit: exit => exits.push(exit),
  });
  try {
    head.start();
    head.send("initial fixture", randomUUID());
    await until(() => items.some(item => item.kind === "result" && item.text === "initial report"), { what: "initial result" });
    const leaf = await until(() => run.observed("leaf-ready"), { what: "same-group child ready" });
    const leader = head.pid;
    head.finish();
    if (expectEof) await until(() => run.observed("stdin-eof"), { what: "EOF reached the live process" });
    const stopped = crashes ? undefined : head.terminate(5_000);
    await until(() => !alive(leader) && run.observed("leaf-sigterm"), { what: "abort signalled the owned descendant after EOF" });
    expect(head.gone()).toBe(false);
    expect(groupMembers(leader)).toContain(leaf.pid);
    expect(exits).toEqual([]);
    run.release();
    await stopped;
    await head.exited;
    expect(head.gone()).toBe(true);
    expect(alive(leaf.pid)).toBe(false);
    expect(exits).toEqual([expect.objectContaining({ expected: !crashes, ...(crashes ? { code: 17 } : {}) })]);
    expect(run.events().filter(event => event.event === "stdin-eof")).toHaveLength(expectEof ? 1 : 0);
    expect(items.filter(item => item.kind === "result").map(item => item.text)).toEqual(["initial report"]);
  } finally { run.release(); await head.terminate(); await run.dispose("head-abort-drain"); }
}, 15_000);

posixTest("escalates a Stop that interrupts a hung Kit drain using the existing grace period", async () => {
  const run = await fixture("kit");
  const items: StreamItem[] = [];
  const exits: HeadExit[] = [];
  const head = run.head(run.config, { onItem: item => items.push(item), onExit: exit => exits.push(exit) });
  try {
    head.start();
    head.send("initial fixture", randomUUID());
    await until(() => items.some(item => item.kind === "result"), { what: "initial result" });
    const leaf = await until(() => run.observed("leaf-ready"), { what: "the same-group child is blocking drain" });
    const leader = head.pid;
    head.finish();
    await until(() => run.observed("stdin-eof"), { what: "the child is still hung after EOF" });
    const stopped = head.terminate();
    await until(() => run.observed("leaf-sigterm"), { what: "the Stop started with polite termination" });
    expect(head.gone()).toBe(false);
    expect(exits).toEqual([]);
    // The fixture holds the gate throughout Stop. Only process-group escalation can end it.
    expect(await stopped).toMatchObject({ forced: true });
    await head.exited;
    expect(alive(leaf.pid)).toBe(false);
    expect(groupAlive(leader)).toBe(false);
    expect(exits).toEqual([expect.objectContaining({ expected: true })]);
    expect(run.observed("leaf-released")).toBeUndefined();
    expect(run.observed("leader-drained")).toBeUndefined();
  } finally { run.release(); await head.terminate(); await run.dispose("head-stop-bound"); }
}, 15_000);

posixTest("finishes without granting an approval that was pending at EOF", async () => {
  const run = await fixture("kit");
  const items: StreamItem[] = [];
  const exits: HeadExit[] = [];
  const head = run.head({ ...run.config, env: { CLAUDE_FINISH_APPROVAL_RESULT: "1" } }, { onItem: item => items.push(item), onExit: exit => exits.push(exit) });
  try {
    head.start();
    head.send("hold active approval", randomUUID());
    const card = await until(() => items.find(item => item.kind === "permission"), { what: "a live pending Read" });
    await until(() => run.observed("leaf-ready"), { what: "same-group child ready" });
    head.finish();
    head.answer(card.requestId, true, card.input);
    await until(() => run.observed("stdin-eof"), { what: "wire EOF with the approval cancelled" });
    expect(exits).toEqual([]);
    run.release();
    await head.exited;
    expect(exits).toEqual([expect.objectContaining({ code: 0, expected: true })]);
    expect(items.filter(item => item.kind === "permission" || item.kind === "permissionCancelled")).toEqual([
      card, { kind: "permissionCancelled", requestId: card.requestId },
    ]);
    expect(run.events().filter(event => event.event === "permission-decision")).toEqual([
      expect.objectContaining({ behavior: "deny" }),
    ]);
    expect(items.filter(item => item.kind === "result").map(item => item.text)).toEqual(["first command settled", "drained final"]);
    expect(run.observed("leaf-sigterm")).toBeUndefined();
  } finally { run.release(); await head.terminate(); await run.dispose("head-finish-approval"); }
}, 15_000);

posixTest("uses explicit Kit Stop to revoke a pending approval before the real group is gone", async () => {
  const run = await fixture("kit");
  const items: StreamItem[] = [];
  const exits: HeadExit[] = [];
  const head = run.head(run.config, { onItem: item => items.push(item), onExit: exit => exits.push(exit) });
  try {
    head.start();
    head.send("hold active approval", randomUUID());
    const card = await until(() => items.find(item => item.kind === "permission"), { what: "Read approval on active command" });
    const leaf = await until(() => run.observed("leaf-ready"), { what: "same-group child ready" });
    const leader = head.pid;
    expect(groupMembers(leader)).toContain(leaf.pid);
    const stopped = head.terminate(5_000);
    await until(() => !alive(leader) && run.observed("leaf-sigterm"), { what: "Stop signalled the group, only child remains" });
    head.answer(card.requestId, true, card.input);
    expect(head.gone()).toBe(false);
    expect(exits).toEqual([]);
    run.release();
    await stopped;
    expect(head.gone()).toBe(true);
    expect(groupAlive(leader)).toBe(false);
    expect(alive(leaf.pid)).toBe(false);
    expect(exits).toEqual([expect.objectContaining({ expected: true })]);
    expect(run.observed("stdin-eof")).toBeUndefined();
    expect(run.events().some(event => event.event === "permission-decision" && event.behavior === "allow")).toBe(false);
    expect(items.filter(item => item.kind === "permission" || item.kind === "permissionCancelled")).toEqual([
      card, { kind: "permissionCancelled", requestId: card.requestId },
    ]);
    expect(items.some(item => item.kind === "result" || item.kind === "delta")).toBe(false);
  } finally { run.release(); await head.terminate(); await run.dispose("head-stop"); }
}, 15_000);

posixTest.each(["hosted", "kit"] as const)("holds a real worker queue until the old group exits (%s)", async route => {
  const run = await fixture(route);
  const heads: ReturnType<typeof run.head>[] = [];
  const reports: { text: string; run: number }[] = [];
  const leakedOutput: string[] = [];
  const processStarts: { pid: number; oldGroupAlive: boolean }[] = [];
  const childItems: StreamItem[] = [];
  let finishInvoked = false;
  const realNow = Date.now;
  let age = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + age);
  const workers = new ClaudeWorkers({
    file: join(run.cwd, "workers.json"), cwd: () => run.cwd, home: run.cwd,
    base: () => ({ ...run.config, env: { CLAUDE_FINISH_HOLD_INITIAL: "1", CLAUDE_FINISH_LEADER_FIRST: route === "kit" ? "1" : "0" } }),
    ownerSessionId: () => "fixture-owner", subagentModel: () => null, keepAliveMs: 25,
    processStarted(pid) { processStarts.push({ pid, oldGroupAlive: heads.length > 1 && groupAlive(heads[0]!.pid) }); },
  }, item => {
    if (item.kind === "permission") leakedOutput.push("permission");
    if (item.kind === "subagentText" && ["drained output", "aborted output"].includes(item.text)) leakedOutput.push(item.text);
  }, (_id, text, number) => { reports.push({ text, run: number }); return true; }, (settings, handlers) => {
    const head = run.head(settings, { ...handlers, onItem(item) { childItems.push(item); handlers.onItem(item); } }, true);
    if (!heads.length) {
      const realFinish = head.finish.bind(head);
      vi.spyOn(head, "finish").mockImplementation(() => { realFinish(); finishInvoked = true; });
    }
    heads.push(head);
    return head;
  });
  try {
    const handoff = await workers.tool("app_handoff", { instructions: "initial fixture" }) as { task_id: string };
    await until(() => childItems.some(item => item.kind === "backgroundStarted"), { what: "worker projected background command" });
    const leaf = await until(() => run.observed("leaf-ready"), { what: "worker descendant ready" });
    const original = heads[0]!;
    const leader = original.pid;
    expect(groupMembers(leader)).toContain(leaf.pid);
    // Age the live background command past the existing report and keep-alive caps before delivering the initial result.
    age = BACKGROUND_HOLDS_MS + 1;
    writeFileSync(join(run.cwd, "release-initial"), "fixture done", { flag: "wx" });
    await until(() => reports[0], { what: "initial worker report" });
    await until(() => finishInvoked, { what: "worker keep-alive called finish" });
    await until(() => run.observed("stdin-eof"), { what: "worker received stdin EOF" });
    if (route === "kit") {
      await until(() => !alive(leader) && childItems.some(item => item.kind === "result" && item.text === "drained final"), {
        what: "the real leader exited and projected its drain final while its child is still alive",
      });
      expect(groupMembers(leader)).toContain(leaf.pid);
      expect(run.observed("leaf-sigterm")).toBeUndefined();
    }
    expect(await workers.sendToWorker(handoff.task_id, "held run")).toMatchObject({ ok: true, how: "newRun", run: 2 });
    expect(await workers.sendToWorker(handoff.task_id, "held steer")).toMatchObject({ ok: true, how: "steered", run: 2 });
    expect(heads).toHaveLength(1);
    expect(reports.map(item => item.run)).toEqual([1]);
    expect(workers.core.get(handoff.task_id)?.processes).toContainEqual(expect.objectContaining({ pid: leader }));
    expect(groupAlive(leader)).toBe(true);
    expect(original.gone()).toBe(false);
    expect(run.events().filter(event => event.event === "prompt").map(event => event.content)).toEqual(["initial fixture"]);
    run.release();
    await until(() => reports[1], { what: "held run resumed and returned report once" });
    expect(groupAlive(leader)).toBe(false);
    expect(alive(leaf.pid)).toBe(false);
    expect(heads).toHaveLength(2);
    expect(heads[1]!.config).toMatchObject({ resume: true, sessionId: original.config.sessionId });
    expect(processStarts).toEqual([{ pid: leader, oldGroupAlive: false }, { pid: heads[1]!.pid, oldGroupAlive: false }]);
    expect(run.events().filter(event => event.event === "prompt").map(event => event.content)).toEqual(["initial fixture", "held run\n\nheld steer"]);
    expect(reports.map(item => item.run)).toEqual([1, 2]);
    expect(reports[0]!.text).toContain("initial report");
    expect(reports[1]!.text).toContain("resumed report");
    expect(reports.some(item => item.text.includes("drained final") || item.text.includes("aborted output"))).toBe(false);
    expect(leakedOutput).toEqual([]);
    if (route === "kit") {
      expect(childItems.filter(item => item.kind === "result" && item.text === "drained final")).toHaveLength(1);
      expect(run.observed("leaf-sigterm")).toBeUndefined();
    }
  } finally { run.release(); await workers.close(); clock.mockRestore(); await run.dispose("worker-finish"); }
}, 15_000);

posixTest.each(["none", "success", "error", "upper-list", "upper-single"] as const)("explicit Worker Stop correlates the resumed run (%s)", async unknownAfterStart => {
  const run = await fixture("kit");
  vi.stubEnv("CLAUDE_FINISH_RESUME_ORPHAN", "1");
  vi.stubEnv("CLAUDE_FINISH_UNKNOWN_RESULT", unknownAfterStart);
  const heads: ReturnType<typeof run.head>[] = [];
  const reports: { text: string; run: number }[] = [];
  const cards: { requestId: string; input: Record<string, unknown> }[] = [];
  const cancelled: string[] = [];
  const resumedResults: { text: string; ok: boolean }[] = [];
  const workers = new ClaudeWorkers({
    file: join(run.cwd, "workers.json"), cwd: () => run.cwd, home: run.cwd, base: () => run.config,
    ownerSessionId: () => "fixture-owner", subagentModel: () => null,
  }, item => {
    if (item.kind === "permission") cards.push({ requestId: item.requestId, input: item.input });
    if (item.kind === "permissionCancelled") cancelled.push(item.requestId);
  }, (_id, text, number) => { reports.push({ text, run: number }); return true; }, (settings, handlers) => {
    const head = run.head(settings, { ...handlers, onItem(item) {
      if (settings.resume && item.kind === "result") resumedResults.push({ text: item.text, ok: item.ok });
      handlers.onItem(item);
    } }, true);
    heads.push(head);
    return head;
  });
  try {
    const handoff = await workers.tool("app_handoff", { instructions: "hold active approval" }) as { task_id: string };
    const card = await until(() => cards[0], { what: "worker pending approval" });
    const leaf = await until(() => run.observed("leaf-ready"), { what: "worker Stop descendant ready" });
    const leader = heads[0]!.pid;
    const stopping = workers.stopWorker(handoff.task_id);
    await until(() => !alive(leader) && run.observed("leaf-sigterm"), { what: "Worker Stop sent SIGTERM while group remains" });
    expect(workers.answer(card.requestId, true, card.input)).toBe(false);
    expect(groupMembers(leader)).toContain(leaf.pid);
    expect(heads).toHaveLength(1);
    expect(reports).toEqual([]);
    run.release();
    expect(await stopping).toBe(true);
    expect(groupAlive(leader)).toBe(false);
    expect(cards).toEqual([card]);
    expect(cancelled).toEqual([card.requestId]);
    expect(reports).toEqual([]);
    expect(run.observed("stdin-eof")).toBeUndefined();
    expect(run.events().some(event => event.event === "permission-decision" && event.behavior === "allow")).toBe(false);

    expect(await workers.sendToWorker(handoff.task_id, "new run after stop")).toMatchObject({ ok: true, how: "newRun", run: 2 });
    if (unknownAfterStart === "success" || unknownAfterStart === "error") {
      await until(() => resumedResults.find(item => unknownAfterStart === "success"
        ? item.text === "unattached result from A" : !item.ok), { what: "unattached result projected as a diagnostic" });
      expect(reports).toEqual([]);
      expect(workers.core.get(handoff.task_id)?.status).toBe("running");
      expect(run.events().filter(event => event.event === "prompt").map(event => event.content)).toEqual(["hold active approval", "new run after stop"]);
      writeFileSync(join(run.cwd, "release-result"), "genuine result can arrive", { flag: "wx" });
    }
    await until(() => reports[0], { what: "fresh worker run reported after its matching echo", timeout: 2400 });
    expect(heads).toHaveLength(2);
    expect(heads[1]!.config).toMatchObject({ resume: true, sessionId: heads[0]!.config.sessionId });
    expect(reports).toEqual([{ run: 2, text: expect.stringContaining("resumed report") }]);
    const expected = ["", "other command's result", "cancelled prior attempt",
      ...(unknownAfterStart === "success" ? ["unattached result from A"] : unknownAfterStart === "error" ? [""] : []), "resumed report"];
    expect(resumedResults.map(item => item.text)).toEqual(expected);
    expect(run.events().filter(event => event.event === "prompt").map(event => event.content)).toEqual(["hold active approval", "new run after stop"]);
    expect(await workers.sendToWorker(handoff.task_id, "kept-alive follow-up")).toMatchObject({ ok: true, how: "newRun", run: 3 });
    await until(() => reports[1], { what: "a duplicate final cannot stall the next offer", timeout: 3000 });
    expect(heads).toHaveLength(2);
    expect(reports).toEqual([
      { run: 2, text: expect.stringContaining("resumed report") },
      { run: 3, text: expect.stringContaining("kept-alive report") },
    ]);
    expect(resumedResults.map(item => item.text)).toEqual([...expected, "kept-alive report"]);
  } finally { run.release(); await workers.close(); await run.dispose("worker-stop"); }
}, 15_000);

posixTest.each([
  ["empty", "ended without a report"],
  ["error", "error_during_execution"],
  ["startup-failure", "process ended before its report"],
] as const)("settles the Worker once on %s through the native route", async (resultCase, expected) => {
  const run = await fixture("kit");
  const reports: string[] = [];
  const projected: string[] = [];
  const workers = new ClaudeWorkers({
    file: join(run.cwd, "workers.json"), cwd: () => run.cwd, home: run.cwd,
    base: () => ({ ...run.config, env: { CLAUDE_FINISH_WORKER_RESULT: resultCase } }),
    ownerSessionId: () => "fixture-owner", subagentModel: () => null,
  }, () => {}, (_id, text) => { reports.push(text); return true; }, (settings, handlers) => run.head(settings, {
    ...handlers, onItem(item) {
      if (item.kind === "command") projected.push(item.state);
      handlers.onItem(item);
    },
  }, true));
  try {
    const handoff = await workers.tool("app_handoff", { instructions: "one attempt" }) as { task_id: string };
    await until(() => reports[0], { what: "owner received terminal outcome" });
    expect(projected).toEqual(resultCase === "startup-failure" ? [] : ["queued", "started", "completed"]);
    expect(reports).toEqual([expect.stringContaining(expected)]);
    expect(reports[0]).toContain('status="failed"');
    expect(reports[0]).not.toContain("unbound setup result");
    expect(workers.core.get(handoff.task_id)?.run).toBe(1);
  } finally { await workers.close(); await run.dispose(resultCase); }
});

posixTest.each(["exit", "stop", "late-result"] as const)("completed without a correlated result keeps the Worker owned until %s", async outcome => {
  const run = await fixture("kit");
  const resultCase = outcome === "late-result" ? "delayed-terminal" : "missing-terminal";
  const items: StreamItem[] = [];
  const reports: { text: string; pidGone: boolean }[] = [];
  const heads: ReturnType<typeof run.head>[] = [];
  const workers = new ClaudeWorkers({
    file: join(run.cwd, "workers.json"), cwd: () => run.cwd, home: run.cwd,
    base: () => ({ ...run.config, env: { CLAUDE_FINISH_WORKER_RESULT: resultCase } }),
    ownerSessionId: () => "fixture-owner", subagentModel: () => null,
  }, () => {}, (_id, text) => {
    reports.push({ text, pidGone: !groupAlive(heads[0]!.pid) });
    return true;
  }, (settings, handlers) => {
    const head = run.head(settings, {
      ...handlers, onItem(item) {
        items.push(item);
        handlers.onItem(item);
      },
    }, true);
    heads.push(head);
    return head;
  });
  try {
    const handoff = await workers.tool("app_handoff", { instructions: "one attempt without an immediate echo" }) as { task_id: string };
    await until(() => items.some(item => item.kind === "result" && item.text === "unbound terminal"), { what: "unattached diagnostic" });
    expect(items.flatMap(item => item.kind === "command" ? [item.state] : [])).toEqual(["queued", "started", "completed"]);
    expect(workers.core.get(handoff.task_id)).toMatchObject({ run: 1, status: "running" });
    expect(heads[0]!.gone()).toBe(false);
    expect(groupAlive(heads[0]!.pid)).toBe(true);
    expect(reports).toEqual([]);
    if (outcome === "stop") {
      expect(await workers.stopWorker(handoff.task_id)).toBe(true);
      expect(heads[0]!.gone()).toBe(true);
      expect(reports).toEqual([]);
    } else {
      writeFileSync(join(run.cwd, "release-result"), outcome, { flag: "wx" });
      await until(() => reports[0], { what: `outcome after ${outcome}` });
      expect(reports).toEqual(outcome === "exit"
        ? [{ text: expect.stringContaining("process ended before its report (exit 17)"), pidGone: true }]
        : [{ text: expect.stringContaining("correlated late terminal"), pidGone: false }]);
      expect(reports[0]!.text).not.toContain("unbound terminal");
    }
    expect(heads).toHaveLength(1);
    expect(run.events().filter(event => event.event === "prompt")).toHaveLength(1);
  } finally { await workers.close(); await run.dispose(resultCase); }
});

// Advance only the Worker's settlement deadline. Process cleanup and I/O keep their ordinary clocks.
function reconciliationClock(settleMs: number) {
  const schedule = globalThis.setTimeout;
  const cancel = globalThis.clearTimeout;
  const pending = new Map<ReturnType<typeof setTimeout>, () => void>();
  const set = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, ms, ...args) => {
    const timer = schedule(callback, ms, ...args);
    if (ms === settleMs) pending.set(timer, () => callback(...args));
    return timer;
  });
  const clear = vi.spyOn(globalThis, "clearTimeout").mockImplementation(timer => {
    if (typeof timer === "object" && timer) pending.delete(timer);
    cancel(timer);
  });
  return {
    count: () => pending.size,
    expire() {
      for (const [timer, run] of pending) {
        pending.delete(timer);
        cancel(timer);
        run();
      }
    },
    restore() {
      for (const timer of pending.keys()) cancel(timer);
      clear.mockRestore();
      set.mockRestore();
    },
  };
}

posixTest.each([
  "expiry", "late", "stop", "stop-after-expiry", "superseded",
  "steer receipt expiry", "steer receipt offered", "steer receipt stop before offer", "steer receipt stop after offer", "steer receipt run ends before offer",
  "steer receipt owner changes before offer", "steer receipt owner changes before ACK", "steer receipt owner changes after ACK",
  "steer receipt query retires before ACK", "steer receipt query retires after ACK",
] as const)("reconciles only the current completed Worker command (%s)", async outcome => {
  const run = await fixture("kit");
  const settleMs = 37_123;
  const clock = reconciliationClock(settleMs);
  const items: StreamItem[] = [];
  const projected: CodexItem[] = [];
  const heads: ReturnType<typeof run.head>[] = [];
  const reports: { id: string; text: string; oldGroupGone: boolean }[] = [];
  const workers = new ClaudeWorkers({
    file: join(run.cwd, "workers.json"), cwd: () => run.cwd, home: run.cwd,
    base: () => ({ ...run.config, env: { CLAUDE_FINISH_WORKER_RESULT: "reconcile" } }),
    ownerSessionId: () => "fixture-owner", subagentModel: () => null, settleMs, maxRunning: () => 1,
  }, item => projected.push(item), (id, text) => {
    reports.push({ id, text, oldGroupGone: !groupAlive(heads[0]!.pid) });
    return true;
  }, (settings, handlers) => {
    const head = run.head(settings, {
      ...handlers, onItem(item) {
        if (!heads[1]) items.push(item);
        handlers.onItem(item);
      },
    }, true);
    heads.push(head);
    return head;
  });
  const wrote = (file: string) => writeFileSync(join(run.cwd, file), "test gate", { flag: "wx" });
  const commands = () => items.flatMap(item => item.kind === "command" ? [item] : []);
  const diagnostic = (text: string) => items.find(item => item.kind === "result" && item.text === text);
  const prompts = () => run.events().filter(event => event.event === "prompt").map(event => event.content);
  const beforeOffer = Promise.withResolvers<void>();
  const releaseOffer = Promise.withResolvers<void>();
  const queueAck = Promise.withResolvers<void>();
  let acknowledge: (() => void) | undefined;
  const ownerChanges = outcome.startsWith("steer receipt owner changes");
  const queryRetires = outcome.startsWith("steer receipt query retires");
  const heldBeforeOffer = outcome === "steer receipt expiry" || outcome === "steer receipt stop before offer" || outcome === "steer receipt run ends before offer"
    || outcome === "steer receipt owner changes before offer";
  const heldAfterOffer = outcome === "steer receipt offered" || outcome === "steer receipt stop after offer"
    || (ownerChanges && !heldBeforeOffer) || queryRetires;
  const steerWords = heldBeforeOffer ? "hold the steer before offer" : "hold the steer receipt after offer";
  const shown = () => projected.filter(item => item.kind === "subagentUser" && item.text === steerWords);
  const openSession = T3BridgeRuntime.prototype.openClaudeSession;
  const sessionSpy = heldBeforeOffer || heldAfterOffer ? vi.spyOn(T3BridgeRuntime.prototype, "openClaudeSession").mockImplementation(async function (this: T3BridgeRuntime, input) {
    const session = await openSession.call(this, input);
    return { ...session, async send(message, offer, onQueued) {
      if (message.message.content !== steerWords) return session.send(message, offer, onQueued);
      if (heldBeforeOffer) {
        beforeOffer.resolve();
        await releaseOffer.promise;
        return session.send(message, offer, onQueued);
      }
      await session.send(message, offer, () => {
        acknowledge = onQueued;
        queueAck.resolve();
      });
      // Hold the host acknowledgement through the real Kit offer, without keeping its query close busy.
      await releaseOffer.promise;
    } };
  }) : undefined;
  try {
    const first = await workers.tool("app_handoff", { instructions: "reconcile first attempt" }) as { task_id: string };
    await until(() => diagnostic("unknown terminal before completion"), { what: "unattached diagnostic in active turn" });
    const leaf = await until(() => run.observed("leaf-ready"), { what: "reconciliation descendant ready" });
    const head = heads[0]!;
    const initial = commands().find(item => item.state === "started")!;
    expect(commands().map(item => item.state)).toEqual(["queued", "started"]);
    expect(groupMembers(head.pid)).toContain(leaf.pid);

    expect(await workers.sendToWorker(first.task_id, "cancel the deferred steer")).toMatchObject({ ok: true, how: "steered" });
    await until(() => commands().find(item => item.state === "cancelled"), { what: "deferred command cancelled without start" });
    expect(await workers.sendToWorker(first.task_id, "absorb the deferred steer")).toMatchObject({ ok: true, how: "steered" });
    await until(() => commands().find(item => item.state === "completed" && item.id !== initial.id), { what: "deferred command absorbed without start" });
    expect(clock.count()).toBe(0);
    clock.expire();
    expect(head.gone()).toBe(false);
    expect(reports).toEqual([]);

    wrote("release-completion");
    await until(() => diagnostic("unknown terminal after completion"), { what: "started command completed without known terminal" });
    expect(commands().filter(item => item.state === "completed" && item.id === initial.id)).toHaveLength(1);
    expect(clock.count()).toBe(1);
    expect(workers.core.get(first.task_id)?.status).toBe("running");
    expect(reports).toEqual([]);

    if (outcome === "late" || outcome === "superseded") {
      if (outcome === "superseded") {
        expect(await workers.sendToWorker(first.task_id, "start a newer attempt")).toMatchObject({ ok: true, how: "steered" });
        await until(() => commands().find(item => item.state === "started" && item.id !== initial.id), { what: "newer command actually started" });
        clock.expire();
        expect(reports).toEqual([]);
        expect(head.gone()).toBe(false);
        wrote("release-follow-up");
      } else {
        wrote("release-result");
      }
      // The fixture's leaf is still alive without a task notification; the report proves an authorized terminal settled.
      await until(() => reports[0], { what: "matching result reaches the owner" });
      expect(clock.count()).toBe(0);
      expect(reports).toEqual([{ id: first.task_id, text: expect.stringContaining(outcome === "late" ? "late correlated first report" : "newer correlated report"), oldGroupGone: false }]);
      clock.expire();
      expect(head.gone()).toBe(false);
      return;
    }

    const queued = outcome === "expiry" || outcome === "steer receipt expiry"
      ? await workers.tool("app_handoff", { instructions: "never-sent queued worker" }) as { task_id: string } : undefined;
    let answered = false;
    const send = outcome === "steer receipt offered"
      ? workers.tool("app_send_message", { task_id: first.task_id, run: 1, message: steerWords })
      : heldBeforeOffer || heldAfterOffer ? workers.sendToWorker(first.task_id, steerWords) : undefined;
    const receipt = send && Promise.resolve(send).then(result => { answered = true; return result; });
    if (heldBeforeOffer) await beforeOffer.promise;
    if (heldAfterOffer) {
      await queueAck.promise;
      await until(() => prompts().includes(steerWords), { what: "the attempted steer reaches the actual wire" });
    }
    if (receipt) {
      expect(shown()).toEqual([]);
      expect(answered).toBe(false);
    }
    if (ownerChanges) {
      const owner = { botId: "next-owner", agentId: "moved-worker", name: "Next owner" };
      const beforeHostResult = outcome === "steer receipt owner changes after ACK";
      if (beforeHostResult) {
        acknowledge!();
        expect(shown()).toHaveLength(1); // Authority still exists at Kit's ACK.
      }
      expect(workers.setWorkerOwner(first.task_id, owner)).toEqual({ ok: true });
      expect(workers.core.get(first.task_id)).toMatchObject({ run: 1, status: "running", owner });
      if (beforeHostResult) {
        // Even moving away and back before the promise settles cannot restore the old grant.
        expect(workers.setWorkerOwner(first.task_id, null)).toEqual({ ok: true });
      }
      expect(await receipt).toEqual({ ok: false, reason: heldBeforeOffer
        ? "Claude did not send this message because the worker changed owners."
        : "Claude may have received this message. Its delivery could not be confirmed." });
      acknowledge?.();
      expect(shown()).toHaveLength(beforeHostResult ? 1 : 0);
      if (beforeHostResult) expect(workers.setWorkerOwner(first.task_id, owner)).toEqual({ ok: true });
      await expect(workers.tool("app_send_message", { task_id: first.task_id, run: 1, message: "the prior owner cannot send" })).rejects.toThrow(/now belongs/);
      releaseOffer.resolve();
      // The host route accepts an independent request from the current authority on the same run.
      expect(await workers.sendToWorker(first.task_id, "start a newer attempt")).toMatchObject({ ok: true, how: "steered", run: 1 });
      await until(() => prompts().includes("start a newer attempt"), { what: "the current owner's fresh prompt" });
      wrote("release-follow-up");
      await until(() => projected.some(item => item.kind === "workerReport"), { what: "the report routes to the current owner" });
      expect(projected.filter(item => item.kind === "workerReport")).toHaveLength(1);
      expect(workers.core.get(first.task_id)?.report.state).toBe("routed");
      expect(reports).toEqual([]);
      expect(prompts().filter(content => content === steerWords)).toHaveLength(heldBeforeOffer ? 0 : 1);
      expect(prompts().filter(content => content === "start a newer attempt")).toHaveLength(1);
      return;
    }
    if (queryRetires) {
      const beforeHostResult = outcome === "steer receipt query retires after ACK";
      if (beforeHostResult) {
        acknowledge!();
        expect(shown()).toHaveLength(1);
      }
      if (!(head instanceof T3ClaudeHead)) throw new Error("The fixture requires a native Head.");
      head.interrupt();
      expect(workers.core.get(first.task_id)).toMatchObject({ run: 1, status: "running" });
      expect(await receipt).toEqual({ ok: false, reason: "Claude may have received this message. Its delivery could not be confirmed." });
      acknowledge!();
      expect(shown()).toHaveLength(beforeHostResult ? 1 : 0);
      releaseOffer.resolve();
      run.release();
      expect(await workers.sendToWorker(first.task_id, "start a newer attempt")).toMatchObject({ ok: true, how: "steered", run: 1 });
      await until(() => prompts().includes("start a newer attempt"), { what: "the replacement query sends a fresh prompt" });
      wrote("release-follow-up");
      await until(() => reports[0], { what: "the replacement query reports independently" });
      expect(reports).toHaveLength(1);
      expect(run.events().filter(event => event.event === "leader-open")).toHaveLength(2);
      expect(prompts().filter(content => content === steerWords)).toHaveLength(1);
      return;
    }
    if (outcome === "steer receipt offered") {
      acknowledge!();
      acknowledge!();
      expect(await receipt).toMatchObject({ task_id: first.task_id, status: "steered", run: 1 });
      expect(shown()).toHaveLength(1);
      releaseOffer.resolve();
      await until(() => commands().find(item => item.state === "started" && item.id !== initial.id), { what: "the confirmed steer starts" });
      wrote("release-follow-up");
      await until(() => reports[0], { what: "the confirmed steer reports" });
      expect(reports).toEqual([{ id: first.task_id, text: expect.stringContaining("newer correlated report"), oldGroupGone: false }]);
      expect(prompts().filter(content => content === steerWords)).toHaveLength(1);
      return;
    }
    if (outcome === "steer receipt run ends before offer") {
      wrote("release-result");
      await until(() => reports[0], { what: "the original run reports while the steer is still held" });
      expect(await receipt).toEqual({ ok: false, reason: "Claude did not send this message before the worker's turn ended." });
      expect(await workers.sendToWorker(first.task_id, "never-sent queued worker")).toMatchObject({ ok: true, how: "newRun", run: 2 });
      releaseOffer.resolve();
      await until(() => reports[1], { what: "the new run reports independently on the kept-alive query" });
      expect(shown()).toEqual([]);
      expect(reports).toEqual([
        { id: first.task_id, text: expect.stringContaining("late correlated first report"), oldGroupGone: false },
        { id: first.task_id, text: expect.stringContaining("queued worker report"), oldGroupGone: false },
      ]);
      expect(heads).toHaveLength(1);
      expect(prompts()).toEqual(["reconcile first attempt", "cancel the deferred steer", "absorb the deferred steer", "never-sent queued worker"]);
      return;
    }
    const stoppedReceipt = outcome === "steer receipt stop before offer" || outcome === "steer receipt stop after offer";
    let stop = outcome === "stop" || stoppedReceipt ? workers.stopWorker(first.task_id) : undefined;
    if (!stop) clock.expire();
    await until(() => run.observed("leaf-sigterm") && !alive(head.pid), { what: "the exact leader retired while its group remains" });
    expect(heads).toHaveLength(1);
    expect(groupMembers(head.pid)).toContain(leaf.pid);
    expect(reports).toEqual([]);
    expect(workers.core.get(first.task_id)?.processes).toContainEqual(expect.objectContaining({ pid: head.pid }));
    expect(await workers.sendToWorker(first.task_id, "do not replay this")).toMatchObject({ ok: false, busy: true });
    const originalPrompts = ["reconcile first attempt", "cancel the deferred steer", "absorb the deferred steer"];
    expect(prompts()).toEqual(heldAfterOffer ? [...originalPrompts, steerWords] : originalPrompts);
    if (receipt) {
      expect(await receipt).toEqual({ ok: false, reason: heldAfterOffer
        ? "Claude may have received this message. Its delivery could not be confirmed."
        : "Claude did not send this message before the worker's turn ended." });
      releaseOffer.resolve();
    }
    if (outcome === "stop-after-expiry") stop = workers.stopWorker(first.task_id);
    run.release();
    await head.exited;

    if (stop) {
      expect(await stop).toBe(true);
      clock.expire();
      expect(reports).toEqual([]);
      if (heldAfterOffer) {
        expect(await workers.sendToWorker(first.task_id, "never-sent queued worker")).toMatchObject({ ok: true, how: "newRun", run: 2 });
        await until(() => reports[0], { what: "the explicit next run on the resumed native session reports" });
        acknowledge!();
        expect(shown()).toEqual([]);
        expect(reports).toEqual([{ id: first.task_id, text: expect.stringContaining("queued worker report"), oldGroupGone: true }]);
        const leaders = run.events().filter(event => event.event === "leader-open");
        expect(leaders).toHaveLength(2);
        expect(leaders[1]).toMatchObject({ resumed: true, session: leaders[0]!.session });
        expect(prompts()).toEqual([...originalPrompts, steerWords, "never-sent queued worker"]);
      }
    } else {
      await until(() => reports.find(report => report.id === queued?.task_id), { what: "the never-sent worker takes the freed slot" });
      expect(reports).toEqual([
        { id: first.task_id, text: expect.stringContaining("terminal result could not be verified"), oldGroupGone: true },
        { id: queued!.task_id, text: expect.stringContaining("queued worker report"), oldGroupGone: true },
      ]);
      expect(reports[0]!.text).toContain('status="failed"');
      expect(reports[0]!.text).not.toMatch(/unknown terminal|late result|do not replay/);
      expect(heads).toHaveLength(2);
      expect(prompts()).toEqual(["reconcile first attempt", "cancel the deferred steer", "absorb the deferred steer", "never-sent queued worker"]);
    }
    expect(clock.count()).toBe(0);
    expect(head.gone()).toBe(true);
    expect(diagnostic("late result after retirement")).toBeUndefined();
    expect(items.some(item => item.kind === "permission" || item.kind === "delta" && item.text === "aborted output")).toBe(false);
    if (receipt) expect(shown()).toEqual([]);
  } finally {
    releaseOffer.resolve();
    sessionSpy?.mockRestore();
    run.release();
    await workers.close();
    clock.restore();
    await run.dispose(`reconcile-${outcome}`);
  }
}, 15_000);

posixTest("includes a witnessed native background wake in the same held Worker report", async () => {
  const run = await fixture("kit");
  const reports: string[] = [];
  let held = false;
  const workers = new ClaudeWorkers({
    file: join(run.cwd, "workers.json"), cwd: () => run.cwd, home: run.cwd,
    base: () => ({ ...run.config, env: { CLAUDE_FINISH_WORKER_RESULT: "background-wake" } }),
    ownerSessionId: () => "fixture-owner", subagentModel: () => null,
  }, () => {}, (_id, text) => { reports.push(text); return true; }, (settings, handlers) => run.head(settings, {
    ...handlers, onItem(item) {
      handlers.onItem(item);
      if (item.kind === "result" && item.text === "held worker report") held = true;
    },
  }, true));
  try {
    await workers.tool("app_handoff", { instructions: "one run with a background wake" });
    await until(() => held, { what: "first result projected into the Worker hold" });
    expect(reports).toEqual([]);
    writeFileSync(join(run.cwd, "release-initial"), "fixture done", { flag: "wx" });
    await until(() => reports[0], { what: "owner received the report after the native wake" });
    expect(reports).toEqual([expect.stringContaining("held worker report\n\nbackground worker report")]);
  } finally { await workers.close(); await run.dispose("worker-wake"); }
});

posixTest.each([false, true])("ends the public input queue and still receives SDK drain output (initial SDK MCP: %s)", async sdkMcp => {
  const run = await fixture("kit");
  const provider = await loadT3Providers();
  const { runPromise } = provider.Effect as { runPromise<T>(effect: unknown): Promise<T> };
  const q = provider.Queue as { unbounded(): unknown; end(queue: unknown): unknown; offer(queue: unknown, message: ClaudeSdkUserMessage): unknown };
  const stream = provider.Stream as { fromQueue(queue: unknown): unknown; toAsyncIterable(stream: unknown): AsyncIterable<ClaudeSdkUserMessage> };
  const queue = await runPromise(q.unbounded());
  let processHandle: ManagedProcess | undefined;
  const query = provider.openClaudeSdkQuery({ prompt: stream.toAsyncIterable(stream.fromQueue(queue)), options: {
    cwd: run.cwd, sessionId: randomUUID(), model: "haiku", persistSession: false, pathToClaudeCodeExecutable: process.execPath,
    ...(sdkMcp ? {
      mcpServers: { botling: provider.createClaudeSdkMcpServer({ name: "botling" }) },
      hooks: { UserPromptSubmit: [{ hooks: [async () => ({})] }] },
    } : {}),
    spawnClaudeCodeProcess(options: { command: string; args: string[]; env: NodeJS.ProcessEnv }) {
      processHandle = processTreeAdapter().spawn(options.command, [wire, ...options.args], { cwd: run.cwd, env: options.env });
      return processHandle.child;
    },
  } });
  const outcomes: string[] = [];
  const collect = (async () => {
    for await (const frame of query) {
      if (isPlainObject(frame) && frame.type === "result" && typeof frame.result === "string") outcomes.push(frame.result);
    }
  })();
  void collect.catch(() => {});
  try {
    await query.initializationResult();
    expect(run.observed("initialize")).toMatchObject({ sdk: sdkMcp ? ["botling"] : [] });
    const message: ClaudeSdkUserMessage = { type: "user", uuid: randomUUID(), parent_tool_use_id: null, message: { role: "user", content: "initial fixture" } };
    expect(await runPromise(q.offer(queue, message))).toBe(true);
    await until(() => outcomes.includes("initial report"), { what: "public SDK initial result" });
    const leaf = await until(() => run.observed("leaf-ready"), { what: "public SDK child ready" });
    expect(await runPromise(q.end(queue))).toBe(true);
    expect(await runPromise(q.offer(queue, { ...message, uuid: randomUUID() }))).toBe(false);
    await until(() => run.observed("stdin-eof"), { what: "SDK closes input when AsyncIterable ends" });
    expect(processHandle?.gone?.()).toBe(false);
    run.release();
    await collect;
    expect(processHandle?.gone?.()).toBe(true);
    expect(alive(leaf.pid)).toBe(false);
    expect(outcomes).toEqual(["initial report", "drained final"]);
    expect(run.observed("leaf-sigterm")).toBeUndefined();
  } finally { run.release(); query.close(); await collect.catch(() => {}); await processHandle?.terminate(); await run.dispose(`sdk-queue-end-${sdkMcp}`); }
}, 15_000);
