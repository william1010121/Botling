import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { UnifiedMcpAggregator } from "../../src/core/agent/mcp-aggregator";
import type { T3ProviderEvent } from "../../src/core/agent/t3-bridge/agy-events";
import { createAgyPermissionDisposition } from "../../src/core/agent/t3-bridge/agy-mcp-wiring";
import { T3BridgeRuntime } from "../../src/core/agent/t3-bridge/runtime";
import { alive, tempDir, until } from "../helpers";

const fixture = join(__dirname, "../fixtures/t3-agy-wire.mjs");

// The ACP runtime launches the fixture directly via its POSIX shebang.
it.skipIf(process.platform === "win32").each([
  { model: "gemini-4-neon-high", worker: false },
  { model: "gemini-pro-orchestrator-neon", worker: true },
])("drives $model through the vendored ACP transport and Botling policy", async ({ model, worker }) => {
  const cwd = tempDir("t3-agy-wire");
  const command = join(cwd, "fixture-acp.mjs");
  writeFileSync(command, readFileSync(fixture), { mode: 0o700, flag: "wx" });
  const runtime = new T3BridgeRuntime({ stateDir: join(cwd, "state") });
  const aggregator = new UnifiedMcpAggregator();
  const scopedTool = worker ? "app_notify_owner" : "app_handoff";
  const items: T3ProviderEvent[] = [];
  let pid: number | undefined;
  try {
    await aggregator.start();
    const mcp = await aggregator.registerSession({
      scope: worker ? "worker" : "head",
      cwd,
      specLocked: () => true,
      builtInTools: [{ name: scopedTool, description: "Fixture app tool.", inputSchema: { type: "object" } }],
    });
    const session = await runtime.openAntigravitySession({
      instanceId: "antigravity-fixture", providerSessionId: randomUUID(), threadId: randomUUID(), command, cwd,
      acpHome: join(cwd, "profile"), model, effort: "xhigh", resume: false,
      bypassPermissions: worker, worker, specLocked: true,
      mcpSession: { serverName: "botling", endpoint: mcp.url, authorizationHeader: `Bearer ${mcp.token}` },
      permissionDisposition: createAgyPermissionDisposition({
        worker, full: worker, isFullActive: () => worker, isSpecLocked: () => true,
        proxiedToolNames: () => new Set(),
      }),
      onEvent: event => items.push(event),
      onProcessPid: processPid => { pid = processPid; },
    });
    expect(session.nativeThreadId).toBe("022abe79-c09c-4405-b6d2-e591ee046403");
    await session.startTurn({
      text: "Run the fixture turn.", messageId: randomUUID(), runOrdinal: 1, providerTurnOrdinal: 1,
      model, effort: "xhigh", bypassPermissions: worker,
    });
    await until(() => items.some(event => event.type === "provider_turn.updated" && event.providerTurn?.status === "completed"),
      { what: "real V2 adapter completed the ACP turn" });
    const receipt = JSON.parse(readFileSync(join(cwd, "wire-receipt.json"), "utf8"));
    expect(receipt).toMatchObject({
      pid, model, disableBuiltInTools: !worker, toolNames: [scopedTool],
      outcomes: ["reject", "reject", "reject", "reject", "allow"],
    });
    expect(receipt.enabledTools).toContain("finish");
    for (const denied of ["run_command", "invoke_subagent", "start_subagent", "write_file", "create_file", "edit_file"]) {
      expect(receipt.enabledTools).not.toContain(denied);
    }
    if (worker) expect(receipt.configChanges).not.toContain("thought_level");
    else expect(receipt.configChanges).toContain("thought_level");
    if (!pid) throw new Error("ACP runtime did not report the fixture PID.");
    expect(alive(pid)).toBe(true);
    await session.close();
    await until(() => !alive(receipt.pid), { what: "owned ACP process exited" });
  } finally {
    await Promise.all([runtime.dispose(), aggregator.close()]);
  }
});
