// "Always allow" on an Antigravity bot: ACP's request → the protocol and the tool bridge name the call → the bot's card, its rules
// and their storage (BotQuestions.ask, as for the other engines) → ACP's answer. No agy, no process: frames in, frames out.
import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Bot } from "../../src/core/bot";
import type { StreamItem } from "../../src/core/agent/stream";
import { AgyAcpHead } from "../../src/core/agent/agy-acp-head";
import { AgyAcpProtocol } from "../../src/core/agent/agy-acp-protocol";
import { AgyMcpBridge } from "../../src/core/agent/agy-mcp";
import { botPrompts } from "../../src/core/prompts";
import { ProcessLedger } from "../../src/core/process/ledger";
import { mainProfile } from "../../src/core/store/workspace";
import { drainMicrotasks } from "../helpers/wait-c";
import { tempDir } from "../helpers";

// The real head checks the installed runtime and helper before it starts; here its process is in memory.
vi.mock("../../src/core/agent/agy-acp-verify", async (actual) => ({
  ...await actual<typeof import("../../src/core/agent/agy-acp-verify")>(), verifyAcpRuntime() {},
}));
vi.mock("../../src/core/agent/agy-mcp", async (actual) => ({
  ...await actual<typeof import("../../src/core/agent/agy-mcp")>(), verifyAgyFileHelper() {},
}));

type Json = Record<string, any>;
const bots: Bot[] = [], clients: AgyAcpProtocol[] = [];
afterEach(async () => { clients.splice(0).forEach((client) => client.close()); for (const bot of bots.splice(0)) await bot.shutdown({ tidy: false }); });

const SERVER = { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.32" }, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, promptCapabilities: { image: true }, _meta: { antigravity: { systemPrompt: { append: true } } } } };
const OPTIONS = [{ kind: "allow_once", optionId: "allow" }, { kind: "reject_once", optionId: "deny" }];

/** A turn under way on an agy bot whose bot.json already holds `saved` as Always allow entries. */
async function open(saved: string[] = []) {
  const dir = tempDir("agy-always"), profile = mainProfile(dir), settings = join(profile.storeDir, "bot.json");
  mkdirSync(profile.storeDir, { recursive: true });
  mkdirSync(join(dir, "acp"), { recursive: true });
  writeFileSync(settings, JSON.stringify({ engine: "agy", heads: { engines: ["agy"], answerWith: "agy" }, alwaysAllowed: saved }));
  const bot = new Bot({ profile, deferStartup: true, ledger: new ProcessLedger(join(dir, "ledger.json")), headConfig() { throw new Error("No agent"); },
    agyConfig: (_p, c) => c, prompts: () => botPrompts({ profile, engine: "agy" }), emit() {}, log() {}, approvalTimeoutMs: 60_000, idleMs: 60_000, interruptGraceMs: 10 });
  bots.push(bot);
  const items: Extract<StreamItem, { kind: "permission" }>[] = [], frames: Json[] = [], granted: unknown[] = [];
  const show = (item: StreamItem) => { if (item.kind === "permission") { items.push(item); bot.ask(head as never, item, null); } };
  const bridge = new AgyMcpBridge(dir, join(dir, "acp"), undefined, undefined, undefined, () => false, show, [], () => ({}), undefined, undefined, {}, [], true, undefined, async () => ({}));
  const client = new AgyAcpProtocol({ command: "/never/agy", cwd: dir, sessionId: "old", resume: false }, (frame) => { frames.push(frame as Json); }, show, () => {},
    { localToolEvents: true, ruleTool: (name, args) => bridge.ruleTool(name, args), onAllow: (title, args) => { granted.push([title, args]); } });
  clients.push(client);
  const head = { running: true, answer(id: string, allow: boolean) { if (id.startsWith("agy-mcp:")) bridge.answer(id, allow); else client.answer(id, allow); } };
  void client.send("work", "turn").catch(() => {});
  const reply = async (result: Json) => { client.receive({ jsonrpc: "2.0", id: frames.findLast((f) => f.method && f.id)!.id, result }); await drainMicrotasks(); };
  await reply(SERVER);
  await reply({ sessionId: "s" });
  for (let i = 0; i < 3; i++) await reply({ configOptions: [{ id: "mode", currentValue: "default" }] });
  expect(frames.at(-1)!.method).toBe("session/prompt");

  let next = 500;
  const card = () => bot.records.findLast((record) => record.permissionTool);
  /** ACP asks; what came of it: ACP's answer at once ("allow"), or the actions a card offers. */
  const asks = (toolCall: Json) => {
    const id = next++, before = items.length;
    client.receive({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId: "s", toolCall: { toolCallId: `c${id}`, kind: "execute", ...toolCall }, options: OPTIONS } });
    expect(items.length).toBe(before + 1);
    return (frames.find((f) => f.id === id && f.result)?.result.outcome.optionId as string | undefined) ?? card()!.choices!.map((choice) => choice.action);
  };
  return { bot, bridge, items, granted, card, asks, saved: () => JSON.parse(readFileSync(settings, "utf8")).alwaysAllowed as string[] };
}
/** How agy 1.5 asks about a tool of Botling's bridge. */
const call = (ToolName: string, Arguments: unknown, ServerName = "botling") => ({ name: "call_mcp_tool", title: `MCP Tool ${ToolName}`, rawInput: { ServerName, ToolName, Arguments } });
const ONCE = ["allowOnce", "deny"], WITH_ALWAYS = ["allowOnce", "alwaysAllow", "deny"];

describe("Always allow on an Antigravity bot", () => {
  it("is offered for a named tool, saved with the bot, answers that tool's next call, and can be taken back", async () => {
    const t = await open();
    expect(t.asks(call("read_file", { path: "a.txt" }))).toEqual(WITH_ALWAYS);
    expect(t.card()).toMatchObject({ permissionTool: "Read", choices: [{}, { label: "Always allow Read" }, {}] });
    t.bot.choose(t.card()!.id, 1);
    expect(t.saved()).toEqual(["Read"]);
    expect(t.asks(call("read_file", { path: "b.txt", offset: 2 }))).toBe("allow");
    // Both reached the bridge as single grants of exactly that call.
    expect(t.granted).toEqual([["botling_read_file", { path: "a.txt" }], ["botling_read_file", { path: "b.txt", offset: 2 }]]);
    expect(t.asks(call("write_file", { path: "b.txt", content: "x" }))).toEqual(ONCE);
    expect(t.bot.removeAlwaysAllowed("Read")).toEqual([]);
    expect(t.asks(call("read_file", { path: "c.txt" }))).toEqual(WITH_ALWAYS);
  });

  it("never offers it for commands and file writes, as on the other engines, but their narrow rules hold", async () => {
    const t = await open(["Bash(npm test)", "Edit(//tmp/out/**)"]);
    expect(t.asks(call("run_command", { command: "npm test", toolSummary: "Tests" }))).toBe("allow");
    for (const command of ["npm test && rm -rf x", "npm run build"]) expect(t.asks(call("run_command", { command })), command).toEqual(ONCE);
    expect(t.card()!.permissionTool).toBe("Bash");
    expect(t.asks(call("write_file", { path: "/tmp/out/a.md", content: "x" }))).toBe("allow");
    for (const path of ["/tmp/out/../b.md", "a.md"]) expect(t.asks(call("write_file", { path, content: "x" })), path).toEqual(ONCE);
  });

  it("asks each time when ACP does not say exactly which tool with which arguments, whatever is allowed", async () => {
    const t = await open(["Read", "Bash", "Write", "mcp__botling", "execute", "other", "Antigravity tool", "read_file", "app_wait"]);
    const vague: Record<string, Json> = {
      "a title alone": { title: "botling_read_file", rawInput: { path: "a.txt" } },
      "a native tool titled like Botling's": { name: "run_command", title: "botling_run_command", rawInput: { command: "ls" } },
      "another server": call("read_file", { path: "a.txt" }, "other"),
      "an unknown tool": call("delete_everything", {}),
      "the filePath alias": call("read_file", { filePath: "a.txt" }),
      "a second path no rule reads": call("write_file", { path: "secret", file_path: "/tmp/ok", content: "x" }),
      "nested arguments": call("run_command", { command: "npm test", arguments: { command: "rm -rf x" } }),
      "a missing argument": call("run_command", {}),
      "arguments as text": call("read_file", "a.txt"),
      "an argument named like an inherited property": call("read_file", { path: "a.txt", constructor: "x" }),
      "a check command": call("app_wait", { label: "job", command: "cat x" }),
    };
    for (const [what, toolCall] of Object.entries(vague)) {
      expect(t.asks(toolCall), what).toEqual(ONCE);
      expect(t.items.at(-1), what).toMatchObject({ tool: "Antigravity action (execute)", noAlways: true });
    }
    // The same calls, named: the entries above do cover them.
    expect(t.asks(call("read_file", { path: "a.txt" }))).toBe("allow");
    expect(t.asks(call("run_command", { command: "ls" }))).toBe("allow");
    // ACP may also name Botling's tool itself, with no server beside it.
    expect(t.asks({ name: "botling_read_file", rawInput: { path: "a.txt" } })).toBe("allow");
  });

  it("asks for no name when the arguments are not the object the card shows, whatever the bridge would say", async () => {
    const t = await open(["Read"]), named = vi.spyOn(t.bridge, "ruleTool").mockReturnValue("Read");
    expect(t.asks(call("read_file", "a.txt"))).toEqual(ONCE);
    expect(named).not.toHaveBeenCalled();
    expect(t.asks(call("read_file", { path: "a.txt" }))).toBe("allow");
  });

  // A worker's: the coordinator's bridge has no file or command tools of its own.
  it("a worker's real head gives its protocol the bridge's names", async () => {
    const dir = tempDir("agy-always-head"), items: StreamItem[] = [];
    mkdirSync(join(dir, "acp"));
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    const child = Object.assign(new ChildProcess(), { stdin, stdout, stderr, stdio: [stdin, stdout, stderr, null, null] as [PassThrough, PassThrough, PassThrough, null, null] });
    const say = (frame: Json) => { stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`); };
    const results: Record<string, (params: Json) => Json> = {
      initialize: () => SERVER, "session/new": () => ({ sessionId: "s" }),
      "session/set_config_option": ({ configId, value }) => ({ configOptions: [{ id: configId, currentValue: value }] }),
    };
    stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString().split("\n").filter(Boolean)) {
        const { id, method, params } = JSON.parse(line) as Json;
        const result = results[method]?.(params);
        if (result) say({ id, result });
        if (method === "session/prompt") say({ id: 500, method: "session/request_permission", params: { sessionId: "s", toolCall: { toolCallId: "c", kind: "read", ...call("read_file", { path: "a.txt" }) }, options: OPTIONS } });
      }
    });
    const head = new AgyAcpHead({ command: "/never/agy", cwd: dir, acpHome: join(dir, "acp"), sessionId: "new", resume: false, worker: true },
      { onItem: (item) => { items.push(item as StreamItem); }, onExit() {} },
      { platform: "test", verified: true, spawn: () => {
        queueMicrotask(() => child.emit("spawn"));
        return { pid: 0, child, gone: () => true, terminate: async () => { child.emit("close", 0, null); return { killed: [], forced: false }; } };
      } });
    try {
      head.start();
      head.send("work", "turn");
      const asked = await vi.waitFor(() => { const item = items.find((i) => i.kind === "permission"); expect(item).toBeDefined(); return item; });
      expect(asked).toMatchObject({ tool: "Read", input: { path: "a.txt" } });
      expect(asked).not.toHaveProperty("noAlways");
    } finally { await head.terminate(); }
  });

  it("the bridge's own cards follow the same names: a check command never gets Always", async () => {
    const t = await open(["Bash", "mcp__botling", "app_wait"]);
    const waiting = expect(t.bridge.invoke("app_wait", { label: "job", command: "cat x" })).rejects.toThrow("did not approve");
    expect(t.card()!.choices!.map((choice) => choice.action)).toEqual(ONCE);
    t.bot.choose(t.card()!.id, 1);
    await waiting;
  });
});
