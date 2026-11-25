import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { UnifiedMcpAggregator } from "../../src/core/agent/mcp-aggregator";
import type { T3ProviderEvent } from "../../src/core/agent/t3-bridge/agy-events";
import { T3BridgeRuntime } from "../../src/core/agent/t3-bridge/runtime";
import { alive, tempDir, until } from "../helpers";

const fixture = join(__dirname, "../fixtures/t3-codex-wire.mjs");

it("opens a Codex V2 thread with scoped HTTP MCP and reaps the app-server", async () => {
  const cwd = tempDir("t3-codex");
  const codexHome = join(cwd, "profile");
  mkdirSync(codexHome);
  const aggregator = new UnifiedMcpAggregator();
  const runtime = new T3BridgeRuntime({ stateDir: join(cwd, "state") });
  const events: T3ProviderEvent[] = [];
  let calls = 0;
  let pid = -1;
  try {
    await aggregator.start();
    const mcp = await aggregator.registerSession({
      scope: "head", cwd,
      builtInTools: [{ name: "app_routines", description: "Read a synthetic fixture result.", inputSchema: { type: "object" } }],
      async onBuiltInToolCall(name, _args, context) {
        expect(name).toBe("app_routines");
        expect(context.scope).toBe("head");
        calls++;
        return "Codex fixture result.";
      },
    });
    const session = await runtime.openCodexSession({
      command: process.execPath, prefixArgs: [fixture], environment: {}, cwd, codexHome, model: "gpt-6-luna",
      instructions: "Fixture instructions.",
      mcpSession: { endpoint: mcp.url, authorizationHeader: `Bearer ${mcp.token}` },
      onEvent: event => events.push(event), onProcessPid: started => { pid = started; },
    });
    expect(session.nativeThreadId).toBe("ce3bed06-708b-4e13-9e37-f809bacb9c0e");
    expect(pid).toBeGreaterThan(0);
    expect(alive(pid)).toBe(true);
    await session.startTurn("Run the fixture.", randomUUID());
    const end = await until(() => events.find(event => event.type === "turn.terminal"), { what: "Codex terminal event" });
    expect(end.status).toBe("completed");
    expect(events.some(event => event.message?.text === "Codex fixture result.")).toBe(true);
    expect(calls).toBe(1);
    await runtime.dispose();
    await until(() => !alive(pid), { what: "Codex app-server exit" });
    await expect(session.startTurn("Run the fixture.", randomUUID())).rejects.toThrow("Codex transport is closed.");
  } finally {
    await Promise.all([runtime.dispose(), aggregator.close()]);
    rmSync(cwd, { force: true, recursive: true });
  }
});

it.each(["hold-initialize", "empty-thread-id"])("reaps the Codex app-server when opening fails (%s)", async (mode) => {
  const cwd = tempDir("t3-codex-opening");
  const runtime = new T3BridgeRuntime({ stateDir: join(cwd, "state") });
  let disposal: Promise<void> | undefined;
  let pid = -1;
  try {
    const opening = runtime.openCodexSession({
      command: process.execPath, prefixArgs: [fixture], environment: { T3_CODEX_WIRE_MODE: mode }, cwd,
      codexHome: cwd, model: "gpt-6-luna", instructions: "Fixture instructions.",
      mcpSession: { endpoint: "http://127.0.0.1:1/mcp", authorizationHeader: "Bearer synthetic-unused" },
      onEvent() {},
      onProcessPid(started) {
        pid = started;
        if (mode === "hold-initialize") disposal = runtime.dispose();
      },
    });
    if (mode === "hold-initialize") {
      await expect(opening).rejects.toThrow();
      expect(disposal).toBeDefined();
      expect(runtime.dispose()).toBe(disposal);
      await disposal;
    } else {
      await expect(opening).rejects.toThrow("Codex returned an invalid thread identity.");
    }
    expect(pid).toBeGreaterThan(0);
    expect(alive(pid)).toBe(false);
  } finally {
    await runtime.dispose();
    rmSync(cwd, { force: true, recursive: true });
  }
});
