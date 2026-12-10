import { HtmlPreviewOutput } from "../../src/core/app-tools/html-preview";
// A Claude coordinator in app-worker mode (the default): the app's tools on the SDK control channel (--mcp-config "sdk"),
// the native Agent/Task tool removed, and the PreToolUse guard that denies any Agent/Task call that still comes,
// foreground or background.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { AGENT_GUARD_HOOK, ClaudeHead, agentGuardDecision, headArguments, type HeadConfig } from "../../src/core/agent/head";
import { CLAUDE_AGENT_GUARD, CLAUDE_APP_SERVER, CLAUDE_APP_TOOLS } from "../../src/core/agent/claude-workers";
import { desktopPrompts, botPrompts, CLAUDE_WORKERS_RULE } from "../../src/core/prompts";
import { claudeWorkersMode, launchSettings } from "../../src/core/settings";
import { appTools } from "../../src/core/app-tools/registry";
import { until } from "../helpers";

const base: HeadConfig = { command: "claude", cwd: "/tmp", sessionId: "s", resume: false, allowedTools: ["Read", "Bash"] };
const app = { appMcp: { server: CLAUDE_APP_SERVER, tools: CLAUDE_APP_TOOLS }, agentGuard: CLAUDE_AGENT_GUARD };
const flag = (args: string[], name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

describe("headArguments", () => {
  it("passes the in-process app server and allows its tools only when the app's tools are on", () => {
    const on = headArguments({ ...base, ...app });
    expect(JSON.parse(flag(on, "--mcp-config")!)).toEqual({ mcpServers: { botling: { type: "sdk", name: "botling" } } });
    expect(flag(on, "--allowedTools")!.split(",")).toEqual(expect.arrayContaining(["Read", "Bash", "mcp__botling__app_handoff", "mcp__botling__app_send_message", "mcp__botling__app_cancel_task"]));
    const off = headArguments(base);
    expect(off).not.toContain("--mcp-config");
    expect(flag(off, "--allowedTools")).toBe("Read,Bash");
  });
  it("removes both names of the native subagent tool only with the guard", () => {
    expect(flag(headArguments({ ...base, ...app }), "--disallowedTools")!.split(",")).toEqual(["AskUserQuestion", "Agent", "Task"]);
    expect(flag(headArguments(base), "--disallowedTools")).toBe("AskUserQuestion");
  });
  it("a lean process (a card worker) takes no other MCP server, no skills or slash commands, only the project's settings files, and no plugins; the app's own server, --settings and --add-dir stay", () => {
    const full = { ...base, ...app, effort: "low", tools: ["Bash", "Read"], pluginDirs: ["/plug"], addDirs: ["/scripts"], allowRules: ["Bash(ls)"], systemPrompt: "RULES" };
    const lean = headArguments({ ...full, lean: true });
    expect(lean).toEqual(expect.arrayContaining(["--strict-mcp-config", "--disable-slash-commands"]));
    expect(flag(lean, "--setting-sources")).toBe("project");
    expect(lean).not.toContain("--plugin-dir");
    expect(flag(lean, "--effort")).toBe("low");
    expect(flag(lean, "--tools")).toBe("Bash,Read");
    expect(flag(lean, "--append-system-prompt")).toBe("RULES");
    expect(flag(lean, "--add-dir")).toBe("/scripts");
    expect(JSON.parse(flag(lean, "--settings")!)).toMatchObject({ permissions: { allow: ["Bash(ls)"] } });
    expect(JSON.parse(flag(lean, "--mcp-config")!).mcpServers.botling).toEqual({ type: "sdk", name: "botling" });
    // Not lean: as before.
    const plain = headArguments(full);
    for (const gone of ["--strict-mcp-config", "--disable-slash-commands", "--setting-sources"]) expect(plain).not.toContain(gone);
    expect(flag(plain, "--plugin-dir")).toBe("/plug");
  });
  it("uses the Workflow plan SDK allowlist without configured MCP, plugins or native mutation tools", () => {
    const config: HeadConfig = { ...base, ...app, engineLayer: true, workflowPlanning: true, bypassPermissions: true, allowRules: ["Bash"],
      pluginDirs: ["/plugins"], pluginMcp: { helper: { command: "/unused" } },
      externalMcp: { external: { command: "/unused" } },
      appMcp: { server: CLAUDE_APP_SERVER, tools: appTools("claude", { workflow: true, workflowPlanning: true }) } };
    const args = headArguments(config);
    expect(args).toContain("--strict-mcp-config");
    expect(args).not.toContain("--plugin-dir");
    expect(flag(args, "--setting-sources")).toBe("");
    expect(flag(args, "--tools")).toBe("Read,Glob,Grep");
    expect(flag(args, "--permission-mode")).toBe("default");
    expect(flag(args, "--allowedTools")?.split(",")).not.toContain("Bash");
    expect(args).not.toContain("--settings");
    expect(JSON.parse(flag(args, "--mcp-config")!)).toEqual({ mcpServers: { botling: { type: "sdk", name: "botling" } } });
  });

  it("a harmless (test) session is never lean", () => {
    const args = headArguments({ ...base, ...app, harmless: true, lean: true, systemPrompt: "RULES", pluginDirs: ["/plug"] });
    // (--strict-mcp-config is harmless mode's own flag; the lean ones are not added on top.)
    for (const gone of ["--disable-slash-commands", "--setting-sources", "--plugin-dir", "--append-system-prompt"]) expect(args).not.toContain(gone);
    expect(args.filter((arg) => arg === "--strict-mcp-config")).toHaveLength(1);
  });
  it("gives a harmless (test) session neither", () => {
    const args = headArguments({ ...base, ...app, harmless: true });
    expect(args).not.toContain("--mcp-config");
    expect(args.join(" ")).not.toContain("Agent");
  });
});

function transport(config: Partial<HeadConfig>, onAppTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>) {
  const writes: any[] = [], items: any[] = [];
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  child.stdin.on("data", (chunk) => { for (const line of String(chunk).split("\n").filter(Boolean)) writes.push(JSON.parse(line)); });
  const head = new ClaudeHead({ ...base, ...config }, { onItem: (i) => items.push(i), onExit() {}, ...(onAppTool ? { onAppTool } : {}) },
    { platform: "test", verified: true, spawn: () => ({ pid: 1, child, terminate: async () => ({ killed: [], forced: false }) }) } as any);
  head.start();
  const receive = (value: unknown) => child.stdout.write(JSON.stringify(value) + "\n");
  const answered = (...ids: string[]) => until(() => ids.every((id) => writes.some((w) => w.response?.request_id === id)), { what: `the answers to ${ids.join(", ")}` });
  return { head, writes, items, receive, answered };
}

describe("the coordinator's initialize", () => {
  it("registers the Agent guard next to the Monitor hook and names the in-process server, before any input", () => {
    const t = transport({ ...app, allowedTools: ["Monitor"] });
    t.head.send("work", "u1");
    expect(t.writes).toHaveLength(1);
    expect(t.writes[0].request).toMatchObject({ subtype: "initialize", sdkMcpServers: ["botling"],
      hooks: { PreToolUse: [{ matcher: "^(Agent|Task)$", hookCallbackIds: [AGENT_GUARD_HOOK] }, { matcher: "^(Bash|Monitor)$", hookCallbackIds: ["botling-background-cap"] }] } });
    t.receive({ type: "control_response", response: { subtype: "success", request_id: t.writes[0].request_id, response: {} } });
    expect(t.writes[1]).toMatchObject({ type: "user", uuid: "u1" });
  });
  it("has neither without the app's tools", () => {
    const t = transport({});
    expect(t.writes[0].request.sdkMcpServers).toBeUndefined();
    expect(JSON.stringify(t.writes[0].request.hooks)).not.toContain("Agent");
  });
});

describe("the guard", () => {
  const hook = (t: ReturnType<typeof transport>, input: Record<string, unknown>, id: string) => {
    t.receive({ type: "control_request", request_id: id, request: { subtype: "hook_callback", callback_id: AGENT_GUARD_HOOK, input: { hook_event_name: "PreToolUse", ...input } } });
  };
  it("denies a background and a foreground Agent call alike, and Task, with the app_handoff instruction", async () => {
    const t = transport(app);
    hook(t, { tool_name: "Agent", tool_input: { description: "d", prompt: "p", run_in_background: true } }, "h1");
    hook(t, { tool_name: "Agent", tool_input: { description: "d", prompt: "p" } }, "h2");
    hook(t, { tool_name: "Task", tool_input: { description: "d", prompt: "p" } }, "h3");
    await t.answered("h1", "h2", "h3");
    for (const id of ["h1", "h2", "h3"]) {
      const answer = t.writes.find((w) => w.response?.request_id === id).response.response;
      expect(answer.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
      expect(answer.hookSpecificOutput.permissionDecisionReason).toContain("app_handoff");
    }
    expect(t.items).toEqual([]);
  });
  it("refuses native execution and external tools during workflow planning, even with bypass enabled", async () => {
    let pending = true;
    const t = transport({ ...app, bypassPermissions: true, workflowReviewPending: () => pending });
    expect(t.writes[0].request.hooks.PreToolUse).toContainEqual({
      matcher: ".*", hookCallbackIds: ["botling-workflow-review"],
    });
    function check(id: string, name?: string) {
      t.receive({ type: "control_request", request_id: id, request: {
        subtype: "hook_callback", callback_id: "botling-workflow-review",
        input: { hook_event_name: "PreToolUse", tool_name: name },
      } });
    }
    check("write", "Write");
    check("shell", "Bash");
    check("external", "mcp__outside__do_something");
    check("unknown");
    check("read", "Read");
    await t.answered("write", "shell", "external", "unknown", "read");
    pending = false;
    check("approved", "Write");
    await t.answered("approved");
    const answer = (id: string) => t.writes.find(w => w.response?.request_id === id)?.response.response;
    for (const id of ["write", "shell", "external", "unknown"]) {
      expect(answer(id)?.hookSpecificOutput?.permissionDecision).toBe("deny");
    }
    expect(answer("read")).toEqual({});
    expect(answer("approved")).toEqual({});
  });
  it("leaves other tools alone", () => {
    expect(agentGuardDecision({ hook_event_name: "PreToolUse", tool_name: "Bash" }, "x")).toEqual({});
  });
});

describe("the in-process app server", () => {
  it("answers initialize, tools/list and tools/call on the control channel", async () => {
    const calls: [string, unknown][] = [];
    const t = transport(app, async (name, args) => { calls.push([name, args]); return { accepted: true, task_id: "t-1", run: 1 }; });
    const mcp = (id: string, message: Record<string, unknown>) => t.receive({ type: "control_request", request_id: id, request: { subtype: "mcp_message", server_name: "botling", message: { jsonrpc: "2.0", ...message } } });
    const answer = (id: string) => t.writes.find((w) => w.response?.request_id === id)?.response;
    mcp("m1", { id: 0, method: "initialize", params: { protocolVersion: "2025-11-25" } });
    mcp("m2", { method: "notifications/initialized" });
    mcp("m3", { id: 1, method: "tools/list" });
    mcp("m4", { id: 2, method: "tools/call", params: { name: "app_handoff", arguments: { name: "probe", instructions: "say hi" } } });
    await t.answered("m1", "m2", "m3", "m4");
    expect(answer("m1").response.mcp_response).toMatchObject({ id: 0, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } } });
    expect(answer("m2").response.mcp_response).toEqual({ jsonrpc: "2.0", result: {} });
    expect(answer("m3").response.mcp_response.result.tools.map((tool: any) => tool.name)).toEqual(["app_handoff", "app_send_message", "app_cancel_task", "app_routines", "app_list_models", "app_component_usage", "app_browser_tabs", "app_browser_open", "app_browser_requests", "app_browser_extract", "app_note_outline", "app_note_read", "app_note_search", "app_note_edit", "app_note_insert", "app_note_delete", "app_note_move", "app_note_split", "app_note_merge", "app_note_branch", "html_render", "html_preview"]);
    expect(JSON.parse(answer("m4").response.mcp_response.result.content[0].text)).toEqual({ accepted: true, task_id: "t-1", run: 1 });
    expect(calls).toEqual([["app_handoff", { name: "probe", instructions: "say hi" }]]);
  });
  it("delivers html_preview metadata and a native MCP image block", async () => {
    const png = Buffer.from("PNG fixture");
    const t = transport(app, async () => new HtmlPreviewOutput(
      { png, contentHeight: 382, screenshotHeight: 382 }, { console: [], pageErrors: [], blockedRequests: 0 },
    ));
    t.receive({ type: "control_request", request_id: "preview", request: {
      subtype: "mcp_message", server_name: "botling", message: {
        id: 5, method: "tools/call", params: { name: "html_preview", arguments: { html: "<p>Chart</p>" } },
      },
    } });
    await t.answered("preview");
    const result = t.writes.find(w => w.response?.request_id === "preview").response.response.mcp_response.result;
    expect(JSON.parse(result.content[0].text)).toMatchObject({ contentHeight: 382, width: 728 });
    expect(result.content[1]).toEqual({ type: "image", mimeType: "image/png", data: png.toString("base64") });
  });
  it("returns a tool's error as an MCP error result and refuses another server", async () => {
    const t = transport(app, async () => { throw new Error("Unknown task_id."); });
    t.receive({ type: "control_request", request_id: "e1", request: { subtype: "mcp_message", server_name: "botling", message: { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "app_send_message", arguments: {} } } } });
    t.receive({ type: "control_request", request_id: "e2", request: { subtype: "mcp_message", server_name: "other", message: { jsonrpc: "2.0", id: 6, method: "tools/list" } } });
    await t.answered("e1", "e2");
    const result = t.writes.find((w) => w.response?.request_id === "e1").response.response.mcp_response.result;
    expect(result).toMatchObject({ isError: true, content: [{ type: "text", text: "Unknown task_id." }] });
    expect(t.writes.find((w) => w.response?.request_id === "e2").response.subtype).toBe("error");
  });
});

describe("the prompt and the hidden setting", () => {
  const manager = { name: "p", role: "manager" as const, folder: "/p", memoryPath: ".bot/memory.md", job: null, id: "x" };
  it("tells a Claude bot about app workers by default and keeps native subagents for the hidden fallback", () => {
    const plain = botPrompts({ profile: manager });
    const workers = desktopPrompts(plain, manager).system;
    expect(workers).toContain("Hand real work");
    expect(workers).toContain("app_handoff");
    expect(workers).not.toContain("Delegate real work");
    const native = desktopPrompts(plain, manager, "claude", false).system;
    expect(native).toContain("Delegate real work");
    expect(native).toContain("Agent tool");
    expect(native).not.toContain("app_handoff");
  });
  it("tells a Claude bot with workers to hand real work off, and never tells a worker or the native fallback so", () => {
    const CLAUDE_DELEGATE_RULE = "Hand all real work (building, fixing, researching, editing several files, running tests, anything beyond a few quick reads) to app-managed workers with the app_handoff tool and keep yourself free for the user; do only quick answers yourself.";
    expect(CLAUDE_WORKERS_RULE).toContain(CLAUDE_DELEGATE_RULE);
    const plain = botPrompts({ profile: manager });
    expect(desktopPrompts(plain, manager).system).toContain("Hand real work");
    const mainProfile = { ...manager, role: "main" as const };
    expect(desktopPrompts(botPrompts({ profile: mainProfile }), mainProfile).system).toContain("hand it to an app worker (app_handoff)");
    expect(desktopPrompts(plain, manager, "claude", false).system).not.toContain("Hand real work");
    const codex = desktopPrompts(botPrompts({ profile: manager, engine: "codex" }), manager, "codex");
    expect(codex.system).not.toContain("Hand real work");
    expect(codex.codexWorkerSystem ?? "").not.toContain("Hand real work");
  });
  it("is on unless settings.json says claudeWorkers: native", () => {
    expect(claudeWorkersMode({})).toBe("app");
    expect(claudeWorkersMode({ claudeWorkers: "anything" })).toBe("app");
    expect(claudeWorkersMode({ claudeWorkers: "native" })).toBe("native");
    expect(launchSettings({}).claudeWorkers).toBe("app");
  });
});
