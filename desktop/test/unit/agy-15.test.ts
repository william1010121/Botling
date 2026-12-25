// Antigravity ACP 1.5.x compatibility (Botling 3.1-A): single Go binary `agy acp`, thought_level (incl. xhigh,
// skipped cleanly on Orchestrator models), client-side Full permission without removed mode=yolo, PreToolUse
// policy hooks + permission gate, mcp_botling_* grant normalization, per-handoff model/effort overrides, and
// model discovery.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgyAcpProtocol } from "../../src/core/agent/agy-acp-protocol";
import { verifyAcpRuntime, type AcpVerifyDeps } from "../../src/core/agent/agy-acp-verify";
import { AgyMcpBridge } from "../../src/core/agent/agy-mcp";
import { AgyWorkers, type AgyWorkerHead } from "../../src/core/agent/agy-workers";
import {
  agy15AllowedTools,
  agy15PermissionAction,
  agySpawnArgs,
  buildAgy15PolicyHooks,
  denyToolsMatcher,
  extractBotlingToolName,
  isAgy15Command,
  isSupportedAcpServer,
  checkAcpServer,
  resolveAgyFileHelper,
} from "../../src/core/agent/agy-worker-policy";
import { isAgyUnsupported } from "../../src/core/agent/agy-acp-wire";
import { discoverModels } from "../../src/core/agent/model-discovery";
import { agyRuntimeChoice } from "../../src/core/agy-runtime-settings";
import { ensureAgyFileHelper } from "../../src/core/agy-runtime-install";
import type { AgyConfig } from "../../src/core/agent/agy";

const needed = { loadSession: true, mcpCapabilities: { http: true }, promptCapabilities: { image: true }, _meta: { antigravity: { systemPrompt: { append: true } } } };
const dirs: string[] = [];
const clients: AgyAcpProtocol[] = [];
const managers: AgyWorkers[] = [];
const bridges: AgyMcpBridge[] = [];
const temp = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d; };
const tick = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };

afterEach(async () => {
  clients.splice(0).forEach((c) => c.close());
  for (const m of managers.splice(0)) await m.close();
  for (const b of bridges.splice(0)) await b.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("ACP 1.5.x runtime detection, spawn args, verification, and helper resolution", () => {
  it("classifies 1.4.3 and 1.5.x server agentInfo and rejects unknown runtimes", () => {
    expect(isAgy15Command("/Users/x/.local/bin/agy")).toBe(true);
    expect(isAgy15Command("/opt/rt/agy_acp_server.par")).toBe(false);
    expect(isSupportedAcpServer({ name: "antigravity-acp", version: "1.4.3" })).toBe("1.4");
    expect(isSupportedAcpServer({ name: "Antigravity ACP Server", version: "1.5.16" })).toBe("1.5");
    expect(isSupportedAcpServer({ name: "Antigravity ACP Server", version: "1.5.20-beta" })).toBe("1.5");
    expect(isSupportedAcpServer({ name: "Antigravity ACP Server", version: "1.4.3" })).toBeNull();
    expect(isSupportedAcpServer({ name: "other", version: "1.5.16" })).toBeNull();
    expect(isSupportedAcpServer(null)).toBeNull();
    for (const version of [undefined, 1.5, ["1.5.16"]]) expect(isSupportedAcpServer({ name: "Antigravity ACP Server", version })).toBeNull();
  });

  it("accepts every 1.x from 1.5 on that has what Botling needs, and refuses the rest with what it found", () => {
    const agy = (version: string, over: Record<string, unknown> = {}) =>
      ({ protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version }, agentCapabilities: needed, ...over });
    for (const version of ["1.5.16", "1.6.4", "1.12.0"]) expect(checkAcpServer(agy(version))).toEqual({ version: "1.5" });
    for (const version of ["1.4.9", "2.0.0", "11.6.0", "1.6"]) expect(checkAcpServer(agy(version))).toEqual({ found: version });
    expect(checkAcpServer(agy("1.6.4", { protocolVersion: 2 }))).toEqual({ found: "1.6.4 (ACP protocol 2)" });
    expect(checkAcpServer(agy("1.6.4", { agentInfo: { name: "Other\nServer", version: "1.6.4" } }))).toEqual({ found: "Other?Server 1.6.4" });
    for (const [missing, capabilities] of [
      ["loadSession", { ...needed, loadSession: false }],
      ["mcpCapabilities.http", { ...needed, mcpCapabilities: {} }],
      ["promptCapabilities.image", { ...needed, promptCapabilities: undefined }],
      ["systemPrompt.append", { ...needed, _meta: { antigravity: {} } }],
    ] as const) expect(checkAcpServer(agy("1.6.4", { agentCapabilities: capabilities }))).toEqual({ found: `1.6.4 (missing ${missing})` });
    // The pinned legacy server is judged as before.
    expect(checkAcpServer({ protocolVersion: 1, agentInfo: { name: "antigravity-acp", version: "1.4.3" } })).toEqual({ version: "1.4" });
  });

  it("builds acp subcommand arguments only for 1.5.x and includes addDirs", () => {
    expect(agySpawnArgs("/rt/agy_acp_server.par", "/home/p", ["/extra"])).toEqual([]);
    expect(agySpawnArgs("/Users/x/.local/bin/agy", "/home/p", ["/extra1", "/extra2"])).toEqual([
      "acp", "--gemini-dir", "/home/p", "--app-data-dir", "antigravity-acp",
      "--add-dir", "/extra1", "--add-dir", "/extra2",
    ]);
  });

  it("verifies 1.5.x agy via strict codesign + Google LLC team check without requiring localharness_external", () => {
    const calls = { codesign: 0, sig15: 0, hash: 0 };
    let valid15 = true;
    const deps: AcpVerifyDeps = {
      platform: "darwin", arch: "arm64", memo: new Map(),
      identity: () => "dev1:ino9:100:1:1",
      hash: () => { calls.hash++; return "unused"; },
      codesign: () => { calls.codesign++; },
      verify15Signature: () => { calls.sig15++; if (!valid15) throw new Error("not signed by Google LLC"); },
    };
    verifyAcpRuntime("/Users/x/.local/bin/agy", deps);
    verifyAcpRuntime("/Users/x/.local/bin/agy", deps); // memoized
    expect(calls).toEqual({ codesign: 1, sig15: 1, hash: 0 });
    deps.memo.clear();
    valid15 = false;
    expect(() => verifyAcpRuntime("/Users/x/.local/bin/agy", deps)).toThrow("Google LLC");
  });

  it("resolves standalone helper from managed dir and materializes it cleanly", () => {
    const fakeHome = temp("agy-15-home-");
    const agyBin = join(fakeHome, ".local", "bin", "agy");
    mkdirSync(join(fakeHome, ".local", "bin"), { recursive: true });
    writeFileSync(agyBin, "bin");
    const helperDir = join(fakeHome, "Library/Application Support/Botling/runtimes/antigravity/helper");
    const helperPath = ensureAgyFileHelper({ destination: helperDir, assertLocal: () => {}, helper: () => Buffer.from("HELPER") });
    expect(readFileSync(helperPath, "utf8")).toBe("HELPER");
    expect(resolveAgyFileHelper(agyBin, fakeHome)).toBe(helperPath);
    // Sibling takes precedence if present.
    const sibling = join(fakeHome, ".local", "bin", "botling-agy-file-helper");
    writeFileSync(sibling, "SIB");
    expect(resolveAgyFileHelper(agyBin, fakeHome)).toBe(sibling);
  });

  it("auto-detects ~/.local/bin/agy when unset and auto-upgrades legacy managed 1.4.3 paths on darwin arm64", () => {
    const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const realArch = Object.getOwnPropertyDescriptor(process, "arch")!;
    const setHost = (platform: string, arch: string) => {
      Object.defineProperty(process, "platform", { value: platform });
      Object.defineProperty(process, "arch", { value: arch });
    };
    try {
      setHost("darwin", "arm64");
      const fakeHome = temp("agy-15-detect-");
      const agyBin = join(fakeHome, ".local", "bin", "agy");
      const legacy14 = join(fakeHome, "Library/Application Support/Botling/runtimes/antigravity/1.4.3/agy_acp_server.par");
      const legacy14V3 = join(fakeHome, "Library/Application Support/Botling 3/runtimes/antigravity/1.4.3/agy_acp_server.par");

      // When ~/.local/bin/agy is absent, legacy managed 1.4.3 falls back cleanly.
      expect(agyRuntimeChoice({}, { HOME: fakeHome })).toEqual({ saved: null, override: null, effective: null });
      expect(agyRuntimeChoice({ agyAcpPath: legacy14 }, { HOME: fakeHome })).toEqual({
        saved: legacy14, override: null, effective: legacy14,
      });

      // When ~/.local/bin/agy is present: blank and legacy managed 1.4.3 auto-upgrade.
      mkdirSync(join(fakeHome, ".local", "bin"), { recursive: true });
      writeFileSync(agyBin, "bin");
      expect(agyRuntimeChoice({}, { HOME: fakeHome })).toEqual({ saved: null, override: null, effective: agyBin });
      expect(agyRuntimeChoice({ agyAcpPath: legacy14 }, { HOME: fakeHome })).toEqual({
        saved: legacy14, override: null, effective: agyBin,
      });
      expect(agyRuntimeChoice({ agyAcpPath: legacy14V3 }, { HOME: fakeHome })).toEqual({
        saved: legacy14V3, override: null, effective: agyBin,
      });

      // Explicit custom non-legacy saved paths are preserved even when ~/.local/bin/agy exists.
      expect(agyRuntimeChoice({ agyAcpPath: "/custom/agy_acp_server.par" }, { HOME: fakeHome }).effective).toBe("/custom/agy_acp_server.par");
      expect(agyRuntimeChoice({ agyAcpPath: "/custom/path/agy" }, { HOME: fakeHome }).effective).toBe("/custom/path/agy");
      expect(agyRuntimeChoice({ agyAcpPath: join(fakeHome, "custom/1.4.3/agy_acp_server.par") }, { HOME: fakeHome }).effective).toBe(join(fakeHome, "custom/1.4.3/agy_acp_server.par"));

      // BOTLING_AGY_ACP_PATH override always wins; explicit empty string disables auto-detection.
      expect(agyRuntimeChoice({ agyAcpPath: legacy14 }, { HOME: fakeHome, BOTLING_AGY_ACP_PATH: "/override/agy" })).toEqual({
        saved: legacy14, override: "/override/agy", effective: "/override/agy",
      });
      expect(agyRuntimeChoice({}, { HOME: fakeHome, BOTLING_AGY_ACP_PATH: "" }).effective).toBeNull();
      expect(agyRuntimeChoice({ agyAcpPath: legacy14 }, { HOME: fakeHome, BOTLING_AGY_ACP_PATH: "" }).effective).toBe(legacy14);

      // Non-darwin/arm64 host never auto-upgrades.
      setHost("linux", "x64");
      expect(agyRuntimeChoice({ agyAcpPath: legacy14 }, { HOME: fakeHome }).effective).toBe(legacy14);
    } finally {
      Object.defineProperty(process, "platform", realPlatform);
      Object.defineProperty(process, "arch", realArch);
    }
  });
});

describe("ACP 1.5.x PreToolUse policy hooks and tool-name normalization", () => {
  it("normalizes ACP 1.4.3 and 1.5.x Botling MCP tool names", () => {
    expect(extractBotlingToolName("mcp_botling_read_file")).toBe("read_file");
    expect(extractBotlingToolName("", "Run mcp_botling_write_file")).toBe("write_file");
    expect(extractBotlingToolName("botling_run_command")).toBe("run_command");
    expect(extractBotlingToolName("read_file", "File a.txt")).toBe("");
    expect(extractBotlingToolName("call_mcp_tool", "MCP Tool read_file", { ToolName: "read_file" })).toBe("read_file");
  });

  it("allows a native preview read in Full permission and asks in Approval mode", () => {
    const request = { toolName: "read_file", botlingName: "", autoApp: false, isLocalBridge: false, worker: false };
    expect(agy15PermissionAction({ ...request, full: true, fullPermissionActive: true })).toBe("allow");
    expect(agy15PermissionAction({ ...request, full: false, fullPermissionActive: false })).toBe("ask");
    expect(agy15PermissionAction({ ...request, toolName: "write_file", full: true, fullPermissionActive: true })).toBe("deny");
  });

  it("generates RE2-safe default-deny PreToolUse hooks for Head and Worker boundaries", () => {
    const headHooks = buildAgy15PolicyHooks({ worker: false, full: true }) as any;
    const headMatcher = headHooks["botling-policy"].PreToolUse[0].matcher as string;
    expect(headMatcher).not.toContain("(?!"); // Go RE2 forbids negative lookahead
    // agy 1.6 ignores enabledTools: what the matched hook prints is the only thing that stops the tool.
    const command = headHooks["botling-policy"].PreToolUse[0].hooks[0].command as string;
    expect(JSON.parse(execFileSync("/bin/sh", ["-c", command], { encoding: "utf8" })).decision).toBe("deny");
    const headRe = new RegExp(headMatcher);
    expect(headRe.test("mcp_botling_app_handoff")).toBe(false);
    expect(headRe.test("mcp_botling_read_file")).toBe(false);
    expect(headRe.test("finish")).toBe(false);
    expect(headRe.test("call_mcp_tool")).toBe(false);
    expect(headRe.test("read_file")).toBe(false);
    for (const blocked of ["write_file", "edit_file", "run_command", "invoke_subagent", "define_subagent", "manage_subagents", "send_message", "swarm", "schedule", "run_workflow", "ask_question", "future_builtin_tool"]) {
      expect(headRe.test(blocked), `head should deny ${blocked}`).toBe(true);
    }

    const workerRe = new RegExp((buildAgy15PolicyHooks({ worker: true, full: true }) as any)["botling-policy"].PreToolUse[0].matcher);
    expect(workerRe.test("read_file")).toBe(false);
    expect(workerRe.test("call_mcp_tool")).toBe(false);
    expect(workerRe.test("search_web")).toBe(false);
    expect(workerRe.test("mcp_botling_run_command")).toBe(false);
    expect(workerRe.test("write_file")).toBe(false);
    expect(workerRe.test("edit_file")).toBe(false);
    expect(workerRe.test("run_command")).toBe(true);
    expect(workerRe.test("invoke_subagent")).toBe(true);
    expect(workerRe.test("swarm")).toBe(true);

    expect(agy15AllowedTools({ worker: true, full: false })).toEqual(["finish", "call_mcp_tool"]);
    expect(new RegExp(denyToolsMatcher(["finish"], ["mcp_botling_"])).test("mcp_other_tool")).toBe(true);
  });

  it("AgyMcpBridge.grant accepts mcp_botling_* titles and strips ACP 1.5.x toolSummary/toolAction metadata", async () => {
    const cwd = temp("agy-15-bridge-");
    mkdirSync(join(cwd, "private-profile"));
    writeFileSync(join(cwd, "hello.txt"), "ok");
    const bridge = new AgyMcpBridge(cwd, join(cwd, "private-profile"), undefined, undefined, undefined, () => false);
    bridges.push(bridge);
    bridge.grant("mcp_botling_run_command", { command: "echo hi", toolSummary: "Echo hi", toolAction: "Running echo" });
    // Grant key matches normalized { command: "echo hi" } without toolSummary/toolAction.
    expect((bridge as any).grants.size).toBe(1);
    expect([...(bridge as any).grants.keys()][0]).toBe('run_command:{"command":"echo hi"}');
  });
});

describe("AgyAcpProtocol on ACP 1.5.x", () => {
  function harness15(configExtra: Partial<AgyConfig> = {}, onAllow = vi.fn()) {
    const frames: any[] = [], items: any[] = [], errors: Error[] = [];
    const client = new AgyAcpProtocol(
      { command: "/Users/x/.local/bin/agy", cwd: "/owned", sessionId: "old", resume: false, ...configExtra },
      (m) => frames.push(m),
      (i) => items.push(i),
      (e) => errors.push(e),
      { localToolEvents: true, onAllow },
    );
    clients.push(client);
    const reply = (result: any) => client.receive({ jsonrpc: "2.0", id: frames.findLast((f) => f.method && f.id).id, result });
    const replyErr = (code: number, message: string) => client.receive({ jsonrpc: "2.0", id: frames.findLast((f) => f.method && f.id).id, error: { code, message } });
    return { client, frames, items, errors, reply, replyErr, onAllow };
  }

  it("refuses another major version before any session, in the app's language, as neither quota nor sign-in", async () => {
    for (const [language, words] of [["en", "not a quota or sign-in problem"], ["zh-Hant", "這不是配額或登入問題"]] as const) {
      const h = harness15({ language: () => language });
      const turn = h.client.send("hello", "turn").catch(() => {});
      h.reply({ protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "2.0.0" }, agentCapabilities: needed });
      await turn;
      expect(h.frames.map((f) => f.method)).toEqual(["initialize"]);
      expect(h.errors[0]!.message).toContain("2.0.0");
      expect(h.errors[0]!.message).toContain(words);
      expect(isAgyUnsupported(h.errors[0]!.message)).toBe(true);
    }
  });

  it("grants the inner tool and arguments when a lazy MCP call is approved", async () => {
    const h = harness15({ worker: true });
    const turn = h.client.send("read a file", "turn");
    h.reply({ protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.27" }, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, promptCapabilities: { image: true }, _meta: { antigravity: { systemPrompt: { append: true } } } } });
    await tick();
    h.reply({ sessionId: "s" });
    for (let i = 0; i < 3; i++) {
      await tick();
      h.reply({ configOptions: [{ id: "mode", currentValue: "default" }] });
    }
    await tick();
    const toolCall = {
      name: "call_mcp_tool", title: "MCP Tool read_file", toolCallId: "call",
      rawInput: { ServerName: "botling", ToolName: "read_file", Arguments: { path: "desktop/package.json" } },
    };
    h.client.receive({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "tool_call", ...toolCall } } });
    expect(h.items.some(item => item.kind === "toolUse")).toBe(false); // The bridge owns the file activity.
    h.client.receive({ jsonrpc: "2.0", id: 101, method: "session/request_permission", params: {
      sessionId: "s", toolCall,
      options: [{ kind: "allow_once", optionId: "allow" }, { kind: "reject_once", optionId: "deny" }],
    } });
    expect(h.items).toContainEqual(expect.objectContaining({
      kind: "permission", summary: 'botling_read_file\n{"path":"desktop/package.json"}', input: { path: "desktop/package.json" },
    }));
    expect(h.onAllow).not.toHaveBeenCalled();
    h.client.answer("acp:101", true);
    expect(h.onAllow).toHaveBeenCalledExactlyOnceWith("botling_read_file", { path: "desktop/package.json" });
    expect(h.frames.at(-1)).toMatchObject({ id: 101, result: { outcome: { outcome: "selected", optionId: "allow" } } });
    h.client.receive({ jsonrpc: "2.0", id: h.frames.findLast(frame => frame.method === "session/prompt").id, result: { stopReason: "end_turn" } });
    await expect(turn).resolves.toBe(true);
  });

  it("supports thought_level=xhigh, skips thought_level on Orchestrator without -32602, and keeps wireMode=default under bypassPermissions", async () => {
    // Case 1: Gemini 4 Neon with xhigh + Full permission
    const h1 = harness15({ model: "gemini-4-neon-xhigh", effort: "xhigh", bypassPermissions: true });
    const done1 = h1.client.send("hi", "u1");
    h1.reply({ protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.16" }, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, promptCapabilities: { image: true }, _meta: { antigravity: { systemPrompt: { append: true } } } } });
    await tick();
    const sessionNew = h1.frames.at(-1);
    expect(sessionNew.method).toBe("session/new");
    expect(sessionNew.params._meta.disableBuiltInTools).toBe(false);
    expect(sessionNew.params._meta.antigravity.enabledTools).toContain("read_file");
    h1.reply({
      sessionId: "s1",
      models: { currentModelId: "gemini-4-neon-high", availableModels: [{ modelId: "gemini-4-neon-xhigh" }, { modelId: "gemini-pro-orchestrator-neon" }] },
      configOptions: [
        { id: "model", currentValue: "gemini-4-neon" },
        { id: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }] },
        { id: "mode", currentValue: "default" },
      ],
    });
    await tick();
    // Must request wire mode "default", NEVER removed "yolo"
    expect(h1.frames.at(-1)).toMatchObject({ method: "session/set_config_option", params: { configId: "mode", value: "default" } });
    h1.reply({ configOptions: [{ id: "model", currentValue: "gemini-4-neon" }, { id: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }] }, { id: "mode", currentValue: "default" }] });
    await tick();
    expect(h1.frames.at(-1)).toMatchObject({ method: "session/set_model", params: { modelId: "gemini-4-neon-xhigh" } });
    h1.reply({});
    await tick();
    expect(h1.frames.at(-1)).toMatchObject({ method: "session/set_config_option", params: { configId: "thought_level", value: "xhigh" } });
    h1.reply({ configOptions: [{ id: "model", currentValue: "gemini-4-neon" }, { id: "thought_level", currentValue: "xhigh" }, { id: "mode", currentValue: "default" }] });
    await tick();
    // Second verifyMode + per-turn verifyMode
    h1.reply({ configOptions: [{ id: "mode", currentValue: "default" }] });
    await tick();
    h1.reply({ configOptions: [{ id: "mode", currentValue: "default" }] });
    await tick();
    expect(h1.client.fullPermissionActive).toBe(true);
    expect(h1.frames.at(-1).method).toBe("session/prompt");
    // While turn is active: native run_command is auto-denied; Botling app_handoff and read_file are auto-allowed.
    h1.client.receive({ jsonrpc: "2.0", id: 201, method: "session/request_permission", params: { sessionId: "s1", toolCall: { name: "run_command", title: "echo hi", rawInput: {} }, options: [{ kind: "allow_once", optionId: "allow" }, { kind: "reject_once", optionId: "deny" }] } });
    expect(h1.frames.at(-1)).toMatchObject({ id: 201, result: { outcome: { outcome: "selected", optionId: "deny" } } });
    h1.client.receive({ jsonrpc: "2.0", id: 202, method: "session/request_permission", params: { sessionId: "s1", toolCall: { name: "mcp_botling_read_file", title: "Run mcp_botling_read_file", rawInput: { path: "a" } }, options: [{ kind: "allow_once", optionId: "allow" }, { kind: "reject_once", optionId: "deny" }] } });
    expect(h1.frames.at(-1)).toMatchObject({ id: 202, result: { outcome: { outcome: "selected", optionId: "allow" } } });
    h1.client.receive({ jsonrpc: "2.0", id: h1.frames.findLast((f) => f.method === "session/prompt").id, result: { stopReason: "end_turn" } });
    expect(await done1).toBe(true);
    expect(h1.errors).toEqual([]);
    // Hot-switch model to Orchestrator + effort xhigh
    expect(h1.client.canApplySettings({ model: "gemini-pro-orchestrator-neon", effort: "xhigh" })).toBe(true);

    // Case 2: Orchestrator model omits thought_level via config_option_update -> skips set_config_option(thought_level) cleanly
    const h2 = harness15({ model: "gemini-pro-orchestrator-neon", effort: "high" });
    const done2 = h2.client.send("hi", "u2");
    h2.reply({ protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.16" }, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, promptCapabilities: { image: true }, _meta: { antigravity: { systemPrompt: { append: true } } } } });
    await tick();
    h2.reply({
      sessionId: "s2",
      models: { currentModelId: "gemini-4-neon-high", availableModels: [{ modelId: "gemini-pro-orchestrator-neon" }] },
      configOptions: [{ id: "model", currentValue: "gemini-4-neon" }, { id: "thought_level", currentValue: "high" }, { id: "mode", currentValue: "default" }],
    });
    await tick();
    h2.reply({ configOptions: [{ id: "model", currentValue: "gemini-4-neon" }, { id: "thought_level", currentValue: "high" }, { id: "mode", currentValue: "default" }] });
    await tick();
    // session/set_model to Orchestrator triggers config_option_update without thought_level
    h2.client.receive({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s2", update: { sessionUpdate: "config_option_update", configOptions: [{ id: "model", currentValue: "gemini-pro-orchestrator-neon" }, { id: "mode", currentValue: "default" }] } } });
    h2.reply({});
    await tick();
    // Next call must be verifyMode (NOT thought_level!)
    expect(h2.frames.at(-1)).toMatchObject({ method: "session/set_config_option", params: { configId: "mode", value: "default" } });
    h2.reply({ configOptions: [{ id: "mode", currentValue: "default" }] });
    await tick();
    h2.reply({ configOptions: [{ id: "mode", currentValue: "default" }] });
    await tick();
    expect(h2.frames.some((f) => f.params?.configId === "thought_level")).toBe(false);
    expect(h2.frames.at(-1).method).toBe("session/prompt");
    h2.client.receive({ jsonrpc: "2.0", id: h2.frames.at(-1).id, result: { stopReason: "end_turn" } });
    expect(await done2).toBe(true);
    expect(h2.errors).toEqual([]);
  });

  // A fake ACP 1.5 runtime as agy answers: "gemini-4-neon-low/medium/high/xhigh" are the one model "gemini-4-neon" at that
  // thought_level, so set_model moves thought_level, and a later set_config_option(thought_level) moves the model back.
  function neonRuntime(configExtra: Partial<AgyConfig>) {
    const frames: any[] = [], errors: Error[] = [];
    const state = { thought: "high" };
    const options = () => [
      { id: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon" }, { value: "gemini-pro-orchestrator-neon" }] },
      { id: "thought_level", currentValue: state.thought, options: ["low", "medium", "high", "xhigh"].map((value) => ({ value })) },
      { id: "mode", currentValue: "default" },
    ];
    const models = { currentModelId: "gemini-4-neon-high", availableModels: ["gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-pro-orchestrator-neon"].map((modelId) => ({ modelId })) };
    const client: AgyAcpProtocol = new AgyAcpProtocol(
      { command: "/Users/x/.local/bin/agy", cwd: "/owned", sessionId: "old", resume: false, ...configExtra },
      (m) => {
        frames.push(m);
        if (!m.method || m.id === undefined) return;
        const p = m.params ?? {};
        let result: any = {};
        if (m.method === "initialize") result = { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.28" }, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, promptCapabilities: { image: true }, _meta: { antigravity: { systemPrompt: { append: true } } } } };
        else if (m.method === "session/new") result = { sessionId: "s-neon", models, configOptions: options() };
        else if (m.method === "session/load") result = { models, configOptions: options() };
        else if (m.method === "session/set_model") {
          const level = /^gemini-4-neon-(low|medium|high|xhigh)$/.exec(p.modelId)?.[1];
          if (level) state.thought = level;
        } else if (m.method === "session/set_config_option") {
          if (p.configId === "thought_level") state.thought = p.value;
          result = { configOptions: options() };
        } else if (m.method === "session/prompt") result = { stopReason: "end_turn" };
        queueMicrotask(() => client.receive({ jsonrpc: "2.0", id: m.id, result }));
      },
      () => {},
      (e) => errors.push(e),
      { localToolEvents: true },
    );
    clients.push(client);
    const levelsSent = (from = 0) => frames.slice(from).filter((f) => f.method === "session/set_config_option" && f.params?.configId === "thought_level").map((f) => f.params.value);
    return { client, frames, errors, state, levelsSent };
  }

  it("a model id that names its effort (gemini-4-neon-low) wins over the bot's effort at startup", async () => {
    const h = neonRuntime({ model: "gemini-4-neon-low", effort: "high" });
    await expect(h.client.send("hi", "u-low")).resolves.toBe(true);
    expect(h.frames.some((f) => f.method === "session/set_model" && f.params.modelId === "gemini-4-neon-low")).toBe(true);
    expect(h.levelsSent()).not.toContain("high");
    expect(h.state.thought).toBe("low");
    expect(h.errors).toEqual([]);
  });

  it("a resumed head (session/load) on gemini-4-neon-low keeps thought_level low", async () => {
    const h = neonRuntime({ model: "gemini-4-neon-low", effort: "high", resume: true, sessionId: "old" });
    await expect(h.client.send("again", "u-load")).resolves.toBe(true);
    expect(h.frames.some((f) => f.method === "session/load")).toBe(true);
    expect(h.levelsSent()).not.toContain("high");
    expect(h.state.thought).toBe("low");
  });

  it("an effort on a model with no level in its id still applies (Orchestrator, a bare base id)", async () => {
    const h = neonRuntime({ model: "gemini-pro-orchestrator-neon", effort: "medium" });
    await expect(h.client.send("hi", "u-orch")).resolves.toBe(true);
    expect(h.levelsSent()).toEqual(["medium"]);
  });

  it("a hot switch to gemini-4-neon-low with effort high runs Low, and an effort change alone on it sends nothing", async () => {
    const h = neonRuntime({ model: "gemini-4-neon-high", effort: "medium" });
    await expect(h.client.send("hi", "u-hot")).resolves.toBe(true);
    expect(h.state.thought).toBe("high"); // the model's own level, not the bot's medium
    const from = h.frames.length;
    await expect(h.client.applySettings({ model: "gemini-4-neon-low", effort: "high" })).resolves.toBe(true);
    expect(h.levelsSent(from)).not.toContain("high");
    expect(h.state.thought).toBe("low");
    // Now on gemini-4-neon-low: moving the bot's effort to medium changes nothing the model would run with.
    const later = h.frames.length;
    await expect(h.client.applySettings({ model: "gemini-4-neon-low", effort: "medium" })).resolves.toBe(true);
    expect(h.levelsSent(later)).toEqual([]);
    expect(h.state.thought).toBe("low");
  });

  it("after a hot switch to a suffixed model, a later switch to a model without a level runs the effort as set", async () => {
    const h = neonRuntime({ model: "gemini-4-neon-high", effort: "medium" });
    await expect(h.client.send("hi", "u-kept")).resolves.toBe(true);
    await expect(h.client.applySettings({ model: "gemini-4-neon-low", effort: "xhigh" })).resolves.toBe(true);
    const from = h.frames.length;
    // Only the model changes: the effort set beside Neon Low (xhigh, not the Low it ran) now applies.
    await expect(h.client.applySettings({ model: "gemini-pro-orchestrator-neon" })).resolves.toBe(true);
    expect(h.levelsSent(from)).toEqual(["xhigh"]);
  });

  it("a hot switch to a suffixed model with no effort set is accepted and runs the model's level", async () => {
    const h = neonRuntime({ model: "gemini-4-neon-high", effort: "medium" });
    await expect(h.client.send("hi", "u-null")).resolves.toBe(true);
    expect(h.client.canApplySettings({ model: "gemini-4-neon-low", effort: null })).toBe(true);
    await expect(h.client.applySettings({ model: "gemini-4-neon-low", effort: null })).resolves.toBe(true);
    expect(h.state.thought).toBe("low");
    // An effort change alone (no model in it) is read against the model it runs on: nothing to send.
    const from = h.frames.length;
    await expect(h.client.applySettings({ effort: "high" })).resolves.toBe(true);
    expect(h.levelsSent(from)).toEqual([]);
    expect(h.state.thought).toBe("low");
  });

  it("tolerates -32602 race when thought_level is rejected before config_option_update arrives", async () => {
    const h = harness15({ model: "gemini-pro-orchestrator-neon", effort: "high" });
    const done = h.client.send("hi", "u3");
    h.reply({ protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.16" }, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, promptCapabilities: { image: true }, _meta: { antigravity: { systemPrompt: { append: true } } } } });
    await tick();
    h.reply({
      sessionId: "s3",
      models: { currentModelId: "gemini-4-neon-high", availableModels: [{ modelId: "gemini-pro-orchestrator-neon" }] },
      configOptions: [{ id: "thought_level", currentValue: "high" }, { id: "mode", currentValue: "default" }],
    });
    await tick();
    h.reply({ configOptions: [{ id: "thought_level", currentValue: "high" }, { id: "mode", currentValue: "default" }] });
    await tick();
    h.reply({}); // set_model without prior config_option_update
    await tick();
    expect(h.frames.at(-1)).toMatchObject({ method: "session/set_config_option", params: { configId: "thought_level", value: "high" } });
    h.replyErr(-32602, 'Thinking level "high" is not offered for model "Orchestrator (Neon)"');
    await tick();
    expect(h.frames.at(-1)).toMatchObject({ method: "session/set_config_option", params: { configId: "mode", value: "default" } });
    h.reply({ configOptions: [{ id: "mode", currentValue: "default" }] });
    await tick();
    h.reply({ configOptions: [{ id: "mode", currentValue: "default" }] });
    await tick();
    h.client.receive({ jsonrpc: "2.0", id: h.frames.at(-1).id, result: { stopReason: "end_turn" } });
    expect(await done).toBe(true);
    expect(h.errors).toEqual([]);
  });
});

describe("AgyWorkers per-handoff model and effort overrides", () => {
  it("applies optional model and effort (including xhigh) per handoff and keeps them across follow-ups", async () => {
    const home = temp("agy-15-handoff-");
    const starts: AgyConfig[] = [];
    const handlers: any[] = [];
    const events: any[] = [];
    const m = new AgyWorkers(
      { command: "/Users/x/.local/bin/agy", cwd: home, acpHome: home, sessionId: "owner", resume: false, systemPrompt: "coord", workerInstructions: "worker", model: "gemini-4-neon-high", effort: "medium" },
      (e) => events.push(e),
      () => {},
      (config, h) => {
        starts.push(config);
        handlers.push(h);
        const head: AgyWorkerHead = { start() {}, send() {}, answer() {}, async terminate() { return { killed: [], forced: false }; } };
        return head;
      },
    );
    managers.push(m);

    const a = await m.tool("app_handoff", { instructions: "deep work", model: "gemini-pro-orchestrator-neon", effort: "xhigh" });
    expect(starts[0]).toMatchObject({ worker: true, model: "gemini-pro-orchestrator-neon", effort: "xhigh" });
    expect(events.find((e) => e.kind === "subagentRuntime" && e.id === a.task_id)).toMatchObject({ model: "gemini-pro-orchestrator-neon", runtime: { engine: "agy", reasoningEffort: "xhigh" } });
    await expect(m.tool("app_handoff", { instructions: "bad effort", effort: "max" })).rejects.toThrow("Unsupported Antigravity worker effort");

    // Follow-up preserves the handoff's chosen model/effort override.
    handlers[0].onItem({ kind: "init", sessionId: "11111111-2222-4333-8444-555555555555" });
    handlers[0].onItem({ kind: "result", ok: true, text: "done", error: "", subtype: "end_turn" });
    await new Promise((r) => setImmediate(r));
    m.beginReport(a.task_id, 1);
    await m.tool("app_task_checkpoint", { task_id: a.task_id, run: 1, outcome: "blocked", evidence: "need follow-up" });
    await m.tool("app_send_message", { task_id: a.task_id, run: 1, message: "continue" });
    expect(starts[1]).toMatchObject({ resume: true, model: "gemini-pro-orchestrator-neon", effort: "xhigh" });
  });
});

describe("Model discovery with ACP 1.5.x", () => {
  it("accepts Antigravity ACP Server 1.5.x and sends _meta.disableBuiltInTools", async () => {
    const dir = temp("agy-15-discover-");
    const script = join(dir, "fake-15.cjs");
    const log = join(dir, "reqs.jsonl");
    writeFileSync(script, `
const fs = require("fs");
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(log)}, line + "\\n");
  const send = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
  if (m.method === "initialize") send({ protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.16" }, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, promptCapabilities: { image: true }, _meta: { antigravity: { systemPrompt: { append: true } } } } });
  if (m.method === "session/new") send({ sessionId: "s", models: { currentModelId: "gemini-4-neon-high", availableModels: [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }, { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" }] } });
});
`);
    const res = await discoverModels("agy", { file: process.execPath, prefixArgs: [script] });
    expect(res.status).toBe("ready");
    expect(res.models.map((m) => m.id)).toEqual(["gemini-4-neon-high", "gemini-pro-orchestrator-neon"]);
    // No `model` option to try: each model's effort stays unknown (the engine's levels are offered).
    expect(res.models.map((m) => m.efforts)).toEqual([null, null]);
    const reqs = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(reqs[1].params._meta.disableBuiltInTools).toBe(true);
  });

  it("reads each model's effort levels (none on Orchestrator) by selecting it in the disposable discovery session", async () => {
    const dir = temp("agy-15-efforts-");
    const script = join(dir, "fake-15.cjs");
    const log = join(dir, "reqs.jsonl");
    // As ACP 1.5.28 answers: the reply to set_config_option(model) carries that model's configOptions; the
    // id "gemini-4-neon-high" belongs to the "gemini-4-neon" option; the last one is refused.
    writeFileSync(script, `
const fs = require("fs");
const levels = { "gemini-4-neon": ["low", "medium", "high", "xhigh", "bogus"], "gemini-4-carbon": ["low", "medium", "high"], "gemini-pro-orchestrator-neon": null };
const options = (model) => [{ id: "model", currentValue: model, options: Object.keys(levels).concat("refused").map((value) => ({ value })) }]
  .concat(levels[model] ? [{ id: "thought_level", currentValue: "high", options: levels[model].map((value) => ({ value })) }] : [])
  .concat([{ id: "mode", currentValue: "default" }]);
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(log)}, line + "\\n");
  const send = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
  if (m.method === "initialize") send({ protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.28" }, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, promptCapabilities: { image: true }, _meta: { antigravity: { systemPrompt: { append: true } } } } });
  if (m.method === "session/new") send({ sessionId: "s", configOptions: options("gemini-4-neon"), models: { currentModelId: "gemini-4-neon-high", availableModels: [
    { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }, { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
    { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" }, { modelId: "refused-high", name: "Refused" }] } });
  if (m.method === "session/set_config_option") {
    if (m.params.value === "refused") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "no" } }));
    else send({ configOptions: options(m.params.value) });
  }
});
`);
    const res = await discoverModels("agy", { file: process.execPath, prefixArgs: [script] });
    expect(res.status).toBe("ready");
    expect(res.models.map((m) => [m.id, m.efforts])).toEqual([
      ["gemini-4-neon-high", ["low", "medium", "high", "xhigh"]],
      ["gemini-4-carbon-low", ["low", "medium", "high"]],
      ["gemini-pro-orchestrator-neon", []],
      ["refused-high", null],
    ]);
    const reqs = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(reqs.slice(2).map((r) => [r.method, r.params.sessionId, r.params.configId, r.params.value])).toEqual(
      ["gemini-4-neon", "gemini-4-carbon", "gemini-pro-orchestrator-neon", "refused"].map((value) => ["session/set_config_option", "s", "model", value]));
    // Discovery never prompts, authenticates or changes the approval mode.
    expect(reqs.some((r) => /prompt|authenticate/.test(r.method) || r.params?.configId === "mode")).toBe(false);
  });

  // A fake ACP 1.5 runtime whose `model` option lists `bases`; `answer(base)` is its reply to selecting one (undefined: never answers).
  const effortRuntime = (dir: string, bases: string[], answer: string) => {
    const script = join(dir, "fake-15.cjs");
    writeFileSync(script, `
const bases = ${JSON.stringify(bases)};
const options = (model) => [{ id: "model", currentValue: model, options: bases.map((value) => ({ value })) }, { id: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "high" }] }];
const answer = ${answer};
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  const send = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
  if (m.method === "initialize") send({ protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.28" }, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, promptCapabilities: { image: true }, _meta: { antigravity: { systemPrompt: { append: true } } } } });
  if (m.method === "session/new") send({ sessionId: "s", configOptions: options(bases[0]), models: { currentModelId: bases[0], availableModels: bases.map((modelId) => ({ modelId, name: modelId })) } });
  if (m.method === "session/set_config_option") answer(m.params.value, send, options);
});
`);
    return script;
  };

  it("a slow runtime costs the effort levels, never the model list: the probe stops inside discovery's time limit", async () => {
    const bases = ["m0", "m1", "m2", "m3", "m4", "m5", "m6", "m7"];
    // Each selection answers after 1 s: the whole probe would take 8 s against a 4 s limit.
    const script = effortRuntime(temp("agy-15-slow-"), bases, "(value, send, options) => setTimeout(() => send({ configOptions: options(value) }), 1000)");
    const res = await discoverModels("agy", { file: process.execPath, prefixArgs: [script] }, 4_000);
    expect(res.status).toBe("ready");
    expect(res.models.map((m) => m.id)).toEqual(bases);
    expect(res.models.at(-1)!.efforts).toBeNull();
  });

  it("keeps a model's effort unknown when the runtime's reply does not confirm that model was selected", async () => {
    // "m1" answers with the options of the model already selected (m0): its levels are not m1's.
    const script = effortRuntime(temp("agy-15-unconfirmed-"), ["m0", "m1", "m2"], "(value, send, options) => send({ configOptions: options(value === 'm1' ? 'm0' : value) })");
    const res = await discoverModels("agy", { file: process.execPath, prefixArgs: [script] });
    expect(res.status).toBe("ready");
    expect(res.models.map((m) => [m.id, m.efforts])).toEqual([["m0", ["low", "high"]], ["m1", null], ["m2", null]]);
  });
});
