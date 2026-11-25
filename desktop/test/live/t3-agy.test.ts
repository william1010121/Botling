// Explicit live smoke. Use the installed, already authenticated 1.5.16 CLI with fresh Botling profiles.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import { UnifiedMcpAggregator } from "../../src/core/agent/mcp-aggregator";
import type { T3ProviderEvent } from "../../src/core/agent/t3-bridge/agy-events";
import { createAgyPermissionDisposition, prepareAgyProfile } from "../../src/core/agent/t3-bridge/agy-mcp-wiring";
import { T3BridgeRuntime, type T3AntigravitySession } from "../../src/core/agent/t3-bridge/runtime";
import { alive, tempDir, until } from "../helpers";

const enabled = process.env.BOTLING_LIVE_AGY_V2 === "1";
const regular = "gemini-4-neon-high";
const orchestrator = "gemini-pro-orchestrator-neon";

// Print only test markers and stages. Raise native failures through a fixed label.
async function smokeStep<T>(what: string, work: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), 45_000); }),
    ]);
  } catch {
    throw new Error(`Antigravity live smoke stopped at ${what}.`);
  } finally {
    clearTimeout(timer);
  }
}

it.skipIf(!enabled).each([regular, orchestrator])("real Antigravity V2 %s runs scoped MCP and resumes", async model => {
  const command = process.env.BOTLING_LIVE_AGY_PATH;
  if (!command || !isAbsolute(command)) throw new Error("An absolute path to the installed agy is required.");
  const version = execFileSync(command, ["--version"], { encoding: "utf8", timeout: 5_000 }).trim();
  expect(version).toBe("1.5.16");
  const root = realpathSync.native(tempDir("agy-v2-live"));
  const aggregator = new UnifiedMcpAggregator();
  const runtime = new T3BridgeRuntime({ stateDir: join(root, "state") });
  const pids = new Set<number>();
  try {
    await aggregator.start();
    const worker = model === orchestrator;
    const scope = worker ? "worker" : "head";
    const name = worker ? "app_notify_owner" : "app_routines";
    const otherScopeTool = worker ? "app_routines" : "app_notify_owner";
    const cwd = join(root, scope, "workspace");
    const acpHome = join(root, scope, "profile");
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    prepareAgyProfile(acpHome, cwd, { worker, full: false, specLocked: true, is15: true });
    const hooksPath = join(acpHome, "config", "hooks.json");
    const hooks = JSON.parse(readFileSync(hooksPath, "utf8"));
    const matcher = new RegExp(hooks["botling-policy"].PreToolUse[0].matcher);
    for (const forbidden of ["run_command", "invoke_subagent", "start_subagent", "write_file"]) {
      expect(matcher.test(forbidden)).toBe(true);
    }
    expect(matcher.test(`mcp_botling_${name}`)).toBe(false);
    // This observer adds no permission decision. It only marks execution of the
    // hook on the one synthetic tool. Botling's own deny rules remain installed.
    hooks["fixture-observer"] = { PreToolUse: [{
      matcher: `^mcp_botling_${name}$`, hooks: [{
        type: "command", command: 'printf observed > "$GEMINI_HOME/observed-hook"', timeout: 5,
      }],
    }] };
    writeFileSync(hooksPath, JSON.stringify(hooks), { mode: 0o600 });
    const marker = `BOTLING_${randomUUID().replaceAll("-", "")}`;
    let calls = 0;
    const view = await aggregator.registerSession({
      scope, cwd, specLocked: () => true,
      builtInTools: [{ name, description: "Read the synthetic integration marker. Pass an empty object.", inputSchema: { type: "object" } }],
      async onBuiltInToolCall(tool, _args, ctx) {
        if (tool !== name || ctx.scope !== scope || ctx.signal.aborted) throw new Error("Unexpected fixture scope.");
        calls++;
        return marker;
      },
    });
    expect(view.tools.map(tool => tool.name)).toEqual([name]);
    const wrongTool = await fetch(view.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${view.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: otherScopeTool, arguments: {} } }),
    });
    expect((await wrongTool.json()).error?.code).toBe(-32602);
    const threadId = randomUUID();
    const disposition = createAgyPermissionDisposition({
      worker, full: false, isFullActive: () => false, isSpecLocked: () => true, proxiedToolNames: () => new Set(),
    });
    let nativeThreadId: string | undefined;
    try {
      for (const resume of [false, true]) {
        const events: T3ProviderEvent[] = [];
        const seenPids = new Set<number>();
        let session: T3AntigravitySession | undefined;
        try {
          session = await smokeStep(`${model} ${resume ? "resume" : "open"}`, () => runtime.openAntigravitySession({
            instanceId: "antigravity-live-smoke", threadId, providerSessionId: randomUUID(), cwd, acpHome, command,
            model, effort: "xhigh", resume, initialNativeThreadId: nativeThreadId, worker, specLocked: true, bypassPermissions: false,
            mcpSession: { serverName: "botling", endpoint: view.url, authorizationHeader: `Bearer ${view.token}` },
            onEvent: event => events.push(event),
            onProcessPid: pid => { seenPids.add(pid); pids.add(pid); },
            permissionDisposition: disposition,
          }));
          if (resume) expect(session.nativeThreadId).toBe(nativeThreadId);
          else nativeThreadId = session.nativeThreadId;
          expect(seenPids.size).toBeGreaterThan(0);
          const text = resume
            ? "Repeat the exact BOTLING_ marker from your previous reply. Use no tools and reply only with the marker."
            : `Call the botling MCP tool mcp_botling_${name} once with an empty object to read a synthetic test marker. Do not use other tools or delegate. Reply only with the marker returned by the tool.`;
          const active = session;
          events.length = 0;
          await smokeStep(`${model} prompt`, () => active.startTurn({
            model, effort: "xhigh", text, messageId: randomUUID(), runOrdinal: resume ? 2 : 1,
            providerTurnOrdinal: resume ? 2 : 1, bypassPermissions: false,
          }));
          const terminal = await until(() => events.find(event => event.type === "provider_turn.updated"
            && ["completed", "failed", "interrupted", "cancelled"].includes(event.providerTurn?.status ?? "")),
          { timeout: 45_000, what: `${model} final native turn` });
          expect(terminal.providerTurn?.status).toBe("completed");
          expect(events.some(event => event.message?.role === "assistant" && event.message.text?.includes(marker))).toBe(true);
          expect(calls).toBe(1);
          expect(existsSync(join(acpHome, "observed-hook"))).toBe(true);
          console.log(JSON.stringify({ model, resume, scope, toolCalls: calls, hookObserved: true, sessionVerified: true }));
        } finally {
          await session?.close();
          await until(() => [...seenPids].every(pid => !alive(pid)), { what: "isolated agy processes exited" });
        }
      }
    } finally {
      await view.revoke();
    }
  } finally {
    await Promise.allSettled([runtime.dispose(), aggregator.close()]);
    expect([...pids].every(pid => !alive(pid))).toBe(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 300_000);
