import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { UnifiedMcpAggregator } from "../../src/core/agent/mcp-aggregator";
import type { T3ProviderEvent } from "../../src/core/agent/t3-bridge/agy-events";
import { createAgyPermissionDisposition } from "../../src/core/agent/t3-bridge/agy-mcp-wiring";
import { T3BridgeRuntime, type T3AntigravitySessionInput } from "../../src/core/agent/t3-bridge/runtime";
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
    const input: T3AntigravitySessionInput = {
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
    };
    const session = await runtime.openAntigravitySession(input);
    expect(session.nativeThreadId).toBe("022abe79-c09c-4405-b6d2-e591ee046403");
    await session.startTurn({
      text: "Run the fixture turn.", messageId: randomUUID(), runOrdinal: 1, providerTurnOrdinal: 1,
      model, effort: "xhigh", bypassPermissions: worker,
    });
    const completed = await until(() => items.find(event => event.type === "provider_turn.updated" && event.providerTurn?.status === "completed"),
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
    const priorId = completed.providerTurn?.id;
    if (!priorId) throw new Error("Kit did not report the completed turn ID.");

    const nextModel = worker ? "gemini-4-neon-high" : "gemini-pro-orchestrator-neon";
    await session.startTurn({
      text: "Hold the next fixture turn.", messageId: randomUUID(), runOrdinal: 2, providerTurnOrdinal: 2,
      model: nextModel, effort: "xhigh", bypassPermissions: worker,
    });
    const promptPath = join(cwd, "wire-next-prompt.json");
    await until(() => items.some(event => event.type === "message.updated"
      && event.message?.role === "assistant" && event.message.text === "Next fixture turn is ready."),
      { what: "ACP acknowledged the next prompt" });
    const nextPrompt = JSON.parse(readFileSync(promptPath, "utf8"));
    expect(nextPrompt).toMatchObject({
      sessionId: session.nativeThreadId,
      model: nextModel,
      effort: worker ? "xhigh" : null,
    });
    const nextChanges = nextPrompt.configChanges.slice(receipt.configChanges.length);
    expect(nextChanges).toEqual(worker ? ["model", "thought_level"] : ["model"]);
    const active = await until(() => items.find(event => event.type === "provider_turn.updated"
      && event.providerTurn?.status === "running" && event.providerTurn.id !== priorId),
      { what: "Kit reported the second active turn ID" });
    const activeId = active.providerTurn?.id;
    if (!activeId) throw new Error("Kit did not report the active turn ID.");
    const cancelPath = join(cwd, "wire-cancel.json");
    await session.interruptTurn(priorId);
    expect(existsSync(cancelPath)).toBe(false);
    await session.interruptTurn(activeId);
    await until(() => items.some(event => event.type === "provider_turn.updated"
      && event.providerTurn?.id === activeId && event.providerTurn.status === "interrupted"),
      { what: "Kit settled the interrupted turn" });
    expect(JSON.parse(readFileSync(cancelPath, "utf8"))).toEqual({ sessionId: session.nativeThreadId });

    await session.close();
    await until(() => !alive(receipt.pid), { what: "owned ACP process exited" });
    const resumed = await runtime.openAntigravitySession({
      ...input, resume: true, initialNativeThreadId: session.nativeThreadId, providerSessionId: randomUUID(),
    });
    const resume = JSON.parse(readFileSync(join(cwd, "wire-resume.json"), "utf8"));
    expect(resume.sessionId).toBe(session.nativeThreadId);
    expect(resumed.nativeThreadId).toBe(session.nativeThreadId);
    await resumed.close();
    await until(() => !alive(resume.pid), { what: "resumed ACP process exited" });
  } finally {
    await Promise.all([runtime.dispose(), aggregator.close()]);
  }
});
