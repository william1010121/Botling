import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { T3ClaudeHead } from "../../src/core/agent/t3-bridge/claude-head";
import { UnifiedMcpAggregator } from "../../src/core/agent/mcp-aggregator";
import type { StreamItem } from "../../src/core/agent/stream";
import { CoreHarness, MAIN } from "../core-harness";
import { tempDir, until } from "../helpers";

const fixture = join(__dirname, "../fixtures/t3-claude-wire.mjs");

async function start(mode: string, permissionMode: "acceptEdits" | "auto" | "bypassPermissions" = "acceptEdits") {
  const aggregator = new UnifiedMcpAggregator();
  await aggregator.start();
  const cwd = tempDir("t3-claude-wire");
  mkdirSync(join(cwd, "spec"));
  mkdirSync(join(cwd, "site-tools"));
  const id = randomUUID(), messageId = randomUUID();
  const items: StreamItem[] = [];
  const calls: string[] = [];
  let pid = -1;
  const head = new T3ClaudeHead({
    command: process.execPath, prefixArgs: [fixture],
    env: { T3_CLAUDE_TEST_MODE: mode, T3_CLAUDE_TEST_PERMISSION_MODE: permissionMode }, cwd, sessionId: id, resume: false, engineLayer: true,
    autoMode: permissionMode === "auto", bypassPermissions: permissionMode === "bypassPermissions",
    allowedTools: [], model: "haiku", agentGuard: "Botling workers only", specGuard: { writers: [] },
    siteToolsGuard: { folder: join(cwd, "site-tools") },
    appMcp: { server: "botling", tools: [
      { name: "app_notify_owner", description: "Report to the owner.", inputSchema: { type: "object" } },
      { name: "app_handoff", description: "Coordinator only.", inputSchema: { type: "object" } },
    ] },
  }, {
    onItem(item) {
      items.push(item);
      if (mode !== "hold" && item.kind === "permission") head.answer(item.requestId, false, item.input, "Test denial.");
    },
    onExit() {},
    onProcessStarted(value) { pid = value; },
    async onAppTool(name) { calls.push(name); return "worker tool ok"; },
  }, { ensureMcpAggregator: async () => aggregator }, true);
  head.start();
  head.send("native wire", messageId, [], { now: true });
  return {
    head, id, messageId, items, calls, cwd, get pid() { return pid; },
    async close() { try { await head.terminate(); } finally { await aggregator.close(); } },
  };
}

it.each(["acceptEdits", "auto", "bypassPermissions"] as const)(
  "registers and enforces all four SDK hooks in %s, preserving approvals, UUID, wake events and worker HTTP tools",
  async mode => {
    const run = await start("normal", mode);
    try {
      await until(() => !run.head.running || run.items.some(item => item.kind === "result"), { what: "SDK fixture result" });
      expect(run.pid).toBeGreaterThan(0);
      expect(run.calls).toEqual(["app_notify_owner"]);
      expect(run.items).toEqual(expect.arrayContaining([
        { kind: "init", sessionId: run.id },
        { kind: "command", id: run.messageId, state: "started" },
        { kind: "command", id: run.messageId, state: "completed" },
        expect.objectContaining({ kind: "permission", requestId: "permission-1", noAlways: true }),
        expect.objectContaining({ kind: "backgroundStarted", id: "bash-1" }),
        expect.objectContaining({ kind: "subagentEnded", id: "bash-1" }),
        expect.objectContaining({ kind: "result", text: "wire complete", ok: true }),
      ]));
      run.head.finish();
      await run.head.exited;
      expect(run.head.gone()).toBe(true);
    } finally { await run.close(); }
  },
);

it.each(["reject-init", "reject-mcp"])("never sends a queued prompt when Claude reports %s", async mode => {
  const run = await start(mode);
  try {
    await run.head.exited;
    expect(run.pid).toBeGreaterThan(0);
    expect(existsSync(join(run.cwd, "input-received"))).toBe(false);
    expect(run.items).toEqual([]);
    expect(run.head.gone()).toBe(true);
  } finally { await run.close(); }
});


it("interrupts a run, denies its unanswered approval and ends the process tree", async () => {
  const run = await start("hold");
  try {
    await until(() => run.items.some(item => item.kind === "permission"), { what: "pending native approval" });
    run.head.interrupt();
    await until(() => existsSync(join(run.cwd, "approval-decision")) &&
      existsSync(join(run.cwd, "interrupt-received")), { what: "denial and interrupt receipt" });
    expect(readFileSync(join(run.cwd, "approval-decision"), "utf8")).toBe('{"behavior":"deny"}\n');
    expect(run.items).toContainEqual({ kind: "permissionCancelled", requestId: "waiting-permission" });
  } finally {
    await run.close();
    expect(run.head.gone()).toBe(true);
  }
});

it("denies a native Allow when the user interrupts before the SDK receives it", async () => {
  const run = await start("hold");
  try {
    const approval = await until(() => run.items.find(item => item.kind === "permission"), { what: "pending native approval" });
    run.head.answer(approval.requestId, true, approval.input);
    run.head.interrupt();
    const receipt = join(run.cwd, "approval-decision");
    await until(() => existsSync(receipt) && readFileSync(receipt, "utf8").endsWith("\n"), { what: "SDK permission decision" });
    expect(JSON.parse(readFileSync(receipt, "utf8"))).toEqual({ behavior: "deny" });
  } finally {
    await run.close();
  }
});

it("routes the built core's Claude coordinator and its local worker through t3 when selected", async () => {
  const core = new CoreHarness(tempDir("t3-claude-core"), {
    BOTLING_ENGINE_BACKEND: "claude=t3", BOTLING_FAKE_CLI: fixture, T3_CLAUDE_TEST_MODE: "core",
  });
  try {
    const { turnId } = await core.call({ type: "chat.send", botId: MAIN, text: "Start the fixture worker." });
    const finished = () => core.of("turn.finished").map(event => event.event as { turnId: string; status: string; text: string });
    const headTurn = await until(() => finished().find(event => event.turnId === turnId), { what: "coordinator dispatch" });
    expect(headTurn.status).toBe("done");
    expect(headTurn.text).toMatch(/^Dispatched [0-9a-f-]{36}$/);
    const report = await until(() => finished().find(event => event.turnId !== turnId), { what: "worker's report turn" });
    expect(report).toMatchObject({ status: "done", text: "fixture report received" });
  } finally {
    await core.kill("SIGTERM");
  }
});
