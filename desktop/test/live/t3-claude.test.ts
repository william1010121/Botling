// Opt-in. Real Claude + vendored SDK + loopback HTTP MCP + a disposable conversation.
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { T3ClaudeHead } from "../../src/core/agent/t3-bridge/claude-head";
import type { HeadConfig, HeadExit } from "../../src/core/agent/head";
import { UnifiedMcpAggregator } from "../../src/core/agent/mcp-aggregator";
import type { StreamItem } from "../../src/core/agent/stream";
import { alive, tempDir, until } from "../helpers";

const liveClaude = process.env.BOTLING_LIVE_CLAUDE === "1";
const command = process.env.BOTLING_CLAUDE_PATH ?? "claude";

async function runHead(aggregator: UnifiedMcpAggregator, config: HeadConfig, messages: string[], expected: string, calls: string[], allowRead?: string) {
  const items: StreamItem[] = [];
  const approvedReads: string[] = [];
  let exited = false;
  const head = new T3ClaudeHead(config, {
    onItem(item) {
      items.push(item);
      if (item.kind === "permission") {
        const allow = !!allowRead && item.tool === "Read" && item.input.file_path === allowRead;
        if (allow) approvedReads.push(allowRead);
        head.answer(item.requestId, allow, item.input);
      }
    },
    onExit() { exited = true; },
    async onAppTool(name) { calls.push(name); return expected; },
  }, { ensureMcpAggregator: async () => aggregator });
  try {
    head.start();
    for (const [index, message] of messages.entries()) {
      if (index) head.interrupt();
      const uuid = randomUUID();
      const from = items.length;
      head.send(message, uuid);
      await until(() => exited || (
        items.slice(from).some(item => item.kind === "result") &&
        items.some(item => item.kind === "command" && item.id === uuid && item.state === "completed")
      ), { timeout: 60_000, what: "Claude t3 result and command completion" });
      const result = items.slice(from).find(item => item.kind === "result");
      expect(result?.ok ?? false, JSON.stringify({ exited, events: items.map(item => item.kind), subtype: result?.subtype })).toBe(true);
      expect(result?.text.trim() === expected).toBe(true);
      expect(items).toContainEqual({ kind: "command", id: uuid, state: "completed" });
    }
    expect(items).toContainEqual({ kind: "init", sessionId: config.sessionId });
    head.finish();
    await until(() => exited, { timeout: 10_000, what: "Claude t3 graceful exit" });
    expect(head.gone()).toBe(true);
    return approvedReads;
  } finally { await head.terminate(); }
}

it.skipIf(!liveClaude)("Claude t3 resumes the same native conversation and refreshes HTTP authority after interrupt", async () => {
  const cwd = tempDir("t3-claude-live");
  const config: HeadConfig = {
    command, cwd, sessionId: randomUUID(), resume: false,
    model: "haiku", engineLayer: true, persistSession: true, allowedTools: [], tools: [],
    agentGuard: "Botling bridge smoke", specGuard: { writers: [] }, siteToolsGuard: { folder: join(cwd, "site-tools") },
    appMcp: { server: "botling", tools: [{
      name: "app_routines", description: "Return the smoke test marker.", inputSchema: { type: "object", properties: {} },
    }] },
  };
  const aggregator = new UnifiedMcpAggregator();
  const calls: string[] = [];
  const marker = `BRIDGE_${randomUUID().slice(0, 8)}`;
  const useTool = "Call mcp__botling__app_routines once without arguments. Reply with only the marker it returns.";
  await aggregator.start();
  try {
    await runHead(aggregator, config, [useTool], marker, calls);
    expect(calls).toEqual(["app_routines"]);
    await runHead(aggregator, { ...config, resume: true }, ["Repeat the exact marker from your previous reply. Use no tools.", useTool], marker, calls);
    expect(calls).toEqual(["app_routines", "app_routines"]);
  } finally { await aggregator.close(); }
}, 205_000);

it.skipIf(!liveClaude)("Claude t3 authorizes a real native SDK callback inside a started command", async () => {
  const cwd = tempDir("t3-claude-real-permission");
  const file = join(cwd, "permission-smoke.txt");
  const marker = `PERMISSION_${randomUUID().slice(0, 8)}`;
  writeFileSync(file, marker);
  const aggregator = new UnifiedMcpAggregator();
  await aggregator.start();
  try {
    const approvals = await runHead(aggregator, {
      command, cwd, sessionId: randomUUID(), resume: false, model: "haiku", engineLayer: true, persistSession: false,
      allowedTools: [], tools: ["Read"], userSettings: { permissions: { ask: ["Read"] } },
    }, [`Use Read on ${JSON.stringify(file)}, then reply with only its contents.`], marker, [], file);
    expect(approvals).toEqual([file]);
  } finally { await aggregator.close(); }
}, 80_000);

it.skipIf(!liveClaude)("Claude t3 resumes after interrupting a real pending native permission", async () => {
  const cwd = tempDir("t3-claude-active-interrupt");
  const file = join(cwd, "permission-smoke.txt");
  const marker = `INTERRUPT_${randomUUID().slice(0, 8)}`;
  writeFileSync(file, marker);
  const sessionId = randomUUID();
  const items: StreamItem[] = [];
  let exit: HeadExit | undefined;
  const aggregator = new UnifiedMcpAggregator();
  await aggregator.start();
  const head = new T3ClaudeHead({
    command, cwd, sessionId, resume: false, model: "haiku", engineLayer: true, persistSession: true,
    allowedTools: [], tools: ["Read"], userSettings: { permissions: { ask: ["Read"] } },
  }, { onItem(item) { items.push(item); }, onExit(value) { exit = value; } }, { ensureMcpAggregator: async () => aggregator });
  const prompt = `Use Read on ${JSON.stringify(file)}, then reply with only its contents.`;
  try {
    head.start();
    head.send(prompt, randomUUID());
    const first = await until(() => items.find(item => item.kind === "permission"), { timeout: 60_000, what: "native permission before interrupt" });
    expect(first.tool).toBe("Read");
    const oldPid = head.pid;
    head.interrupt();
    const next = randomUUID();
    head.send(prompt, next);
    const fresh = await until(() => items.find((item): item is Extract<StreamItem, { kind: "permission" }> =>
      item.kind === "permission" && item.requestId !== first.requestId),
      { timeout: 60_000, what: "native permission in resumed query" });
    expect(items).toContainEqual({ kind: "permissionCancelled", requestId: first.requestId });
    expect(alive(oldPid)).toBe(false);
    expect(head.pid).not.toBe(oldPid);
    expect(exit).toBeUndefined();
    expect(fresh).toMatchObject({ tool: "Read", input: { file_path: file } });
    head.answer(fresh.requestId, true, fresh.input);
    await until(() => exit || (
      items.some(item => item.kind === "result" && item.ok && item.text.trim() === marker) &&
      items.some(item => item.kind === "command" && item.id === next && item.state === "completed")
    ), { timeout: 60_000, what: "resumed result and command completion" });
    expect(exit).toBeUndefined();
    expect(items.filter(item => item.kind === "init")).toEqual([{ kind: "init", sessionId }, { kind: "init", sessionId }]);
  } finally {
    try { await head.terminate(); }
    finally { await aggregator.close(); }
  }
}, 190_000);

it.skipIf(!liveClaude)("Claude t3 classifies the real CLI's missing resume", async () => {
  const cwd = tempDir("t3-claude-real-missing");
  const aggregator = new UnifiedMcpAggregator();
  await aggregator.start();
  let exit: HeadExit | undefined;
  const head = new T3ClaudeHead({
    command, cwd, sessionId: randomUUID(), resume: true, model: "haiku", engineLayer: true, allowedTools: [], tools: [],
  }, {
    onItem() {},
    onExit(value) { exit = value; },
  }, { ensureMcpAggregator: async () => aggregator });
  try {
    head.start();
    head.send("Missing session smoke", randomUUID());
    await until(() => exit, { timeout: 15_000, what: "real CLI missing resume exit" });
    expect(exit).toMatchObject({ resumeMissing: true, expected: false });
    expect(exit?.setupFailed).toBeUndefined();
  } finally {
    try { await head.terminate(); }
    finally { await aggregator.close(); }
  }
}, 25_000);
