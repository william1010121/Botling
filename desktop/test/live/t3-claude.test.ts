// Opt-in. Real Claude + vendored SDK + loopback HTTP MCP + a disposable conversation.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { expect, it } from "vitest";
import { T3ClaudeHead } from "../../src/core/agent/t3-bridge/claude-head";
import type { HeadConfig } from "../../src/core/agent/head";
import { UnifiedMcpAggregator } from "../../src/core/agent/mcp-aggregator";
import type { StreamItem } from "../../src/core/agent/stream";
import { tempDir, until } from "../helpers";

async function runHead(aggregator: UnifiedMcpAggregator, config: HeadConfig, messages: string[], expected: string, calls: string[]) {
  const items: StreamItem[] = [];
  let exited = false;
  const head = new T3ClaudeHead(config, {
    onItem(item) {
      items.push(item);
      if (item.kind === "permission") head.answer(item.requestId, false, item.input);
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
  } finally { await head.terminate(); }
}

it.skipIf(process.env.BOTLING_LIVE_CLAUDE !== "1")("Claude t3 resumes the same native conversation and refreshes HTTP authority after interrupt", async () => {
  const cwd = tempDir("t3-claude-live");
  const config: HeadConfig = {
    command: process.env.BOTLING_CLAUDE_PATH ?? "claude", cwd, sessionId: randomUUID(), resume: false,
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
