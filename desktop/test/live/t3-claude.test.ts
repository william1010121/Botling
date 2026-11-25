// Opt-in, one short request. Real Claude + vendored SDK + loopback HTTP MCP.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { expect, it } from "vitest";
import { T3ClaudeHead } from "../../src/core/agent/t3-bridge/claude-head";
import { UnifiedMcpAggregator } from "../../src/core/agent/mcp-aggregator";
import type { StreamItem } from "../../src/core/agent/stream";
import { tempDir, until } from "../helpers";

it.skipIf(process.env.BOTLING_LIVE_CLAUDE !== "1")("Claude t3 delivers the native session and UUID and calls Botling over HTTP MCP", async () => {
  const cwd = tempDir("t3-claude-live");
  const aggregator = new UnifiedMcpAggregator();
  await aggregator.start();
  const uuid = randomUUID(), sessionId = randomUUID();
  const items: StreamItem[] = [];
  const calls: string[] = [];
  let exited = false;
  const head = new T3ClaudeHead({
    command: process.env.BOTLING_CLAUDE_PATH ?? "claude", cwd, sessionId, resume: false,
    model: "haiku", engineLayer: true, persistSession: false, allowedTools: [], tools: [],
    agentGuard: "Botling bridge smoke", specGuard: { writers: [] }, siteToolsGuard: { folder: join(cwd, "site-tools") },
    appMcp: { server: "botling", tools: [{
      name: "app_routines", description: "Return the smoke test marker.", inputSchema: { type: "object", properties: {} },
    }] },
  }, {
    onItem(item) {
      items.push(item);
      if (item.kind === "permission") head.answer(item.requestId, false, item.input);
    },
    onExit() { exited = true; },
    async onAppTool(name) { calls.push(name); return "BRIDGE_SMOKE_OK"; },
  }, { ensureMcpAggregator: async () => aggregator });
  try {
    head.start();
    head.send("Call mcp__botling__app_routines once with no arguments, then reply with only the returned marker.", uuid);
    await until(() => exited || items.some(item => item.kind === "result"), { timeout: 60_000, what: "Claude t3 result" });
    const result = items.find(item => item.kind === "result");
    expect(result?.ok ?? false, JSON.stringify({ exited, events: items.map(item => item.kind), subtype: result?.subtype })).toBe(true);
    expect(calls).toEqual(["app_routines"]);
    expect(result?.text.trim() === "BRIDGE_SMOKE_OK").toBe(true);
    expect(items).toContainEqual({ kind: "init", sessionId });
    expect(items).toContainEqual({ kind: "command", id: uuid, state: "completed" });
    head.finish();
    await until(() => exited, { timeout: 10_000, what: "Claude t3 graceful exit" });
    expect(head.gone()).toBe(true);
  } finally {
    try { await head.terminate(); }
    finally { await aggregator.close(); }
  }
}, 80_000);
