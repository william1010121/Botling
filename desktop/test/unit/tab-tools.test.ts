import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { AgyMcpBridge } from "../../src/core/agent/agy-mcp";
import { CLAUDE_APP_TOOLS } from "../../src/core/agent/claude-workers";
import { CodexSession, CodexThreads, MANAGED_TOOL_SIGNATURE } from "../../src/core/agent/codex";
import { managedSignature } from "../../src/core/agent/codex-types";
import { headArguments } from "../../src/core/agent/head";
import { RoutedWorkerTools } from "../../src/core/bot/routed-tools";
import type { BotOptions } from "../../src/core/bot/types";
import { tabInputValidator } from "../../src/core/plugins/tab-declarations";
import { tabMcpTools, TabTools } from "../../src/core/app-tools/tab-tools";
import type { TabRow } from "../../src/contract/tabs";
import { tempDir } from "../helpers";

const plugin = "progress-tab";
const source = { kind: "view", plugin, view: "progress-tab.tab" } as const;
const row: TabRow = { id: "T-577eddda-d24a-4050-b958-4265e6ef7fd2", source, bot: { mode: "own", botId: "child" }, createdAt: 1, pinned: false, hidden: false };
const inputSchema = { type: "object" as const, properties: { page: { type: "string" } }, required: ["page"], additionalProperties: false };
const tool = (name: string, effect: "read" | "ui" | "write", workers?: boolean) =>
  ({ name, effect, description: name, views: [source.view], inputSchema, workers });

function fixture(installed = true) {
  const dir = tempDir("tab-tools");
  const state = { revision: "first", bound: true, installed };
  const invoke = vi.fn(async () => ({ ok: true }));
  const options = {
    offered: (bot: string) => bot === "child" && state.bound ? [
      tool("overview", "read", true), tool("show", "ui"), tool("write", "write"),
    ].map(declaration => ({ owner: "owner", row, plugin, revision: state.revision, declaration })) : [],
    installed: () => state.installed,
    invoke,
    log: vi.fn(),
  };
  return { dir, state, invoke, options, tools: new TabTools(dir, options) };
}

const args = { page: "index.html" };
const current = () => true;

describe("Botling MCP tab tools", () => {
  it("publishes the same bound inventory to Claude, Antigravity and Codex, even when built-in inventories differ", () => {
    const { dir, tools } = fixture();
    for (const botId of ["owner", "child", "other"]) {
      const extras = tools.forBot(botId);
      const expected = botId === "child" ? ["tab_overview", "tab_show", "tab_write"] : [];
      const names = (entries: readonly { name?: unknown }[]) => entries.map(entry => entry.name).filter(name => typeof name === "string" && name.startsWith("tab_"));
      const claude = [...CLAUDE_APP_TOOLS, ...tabMcpTools(extras)];
      expect(names(claude)).toEqual(expected);
      const cli = headArguments({
        command: "claude", cwd: dir, sessionId: "se", resume: false, appMcp: { server: "app", tools: claude }, allowedTools: [],
      });
      expect(cli.filter(arg => arg.includes("mcp__app__tab_")).flatMap(arg => arg.split(",").filter(name => name.startsWith("mcp__app__tab_")))).toEqual(expected.map(name => "mcp__app__" + name));
      const agy = new AgyMcpBridge(dir, dir, undefined, undefined, undefined, undefined, undefined, [], undefined, undefined, undefined, {}, extras);
      expect(names(agy.tools)).toEqual(expected);
      const worker = new AgyMcpBridge(dir, dir, undefined, undefined, undefined, undefined, undefined, [], undefined, undefined, undefined, {}, extras, true);
      expect(names(worker.tools)).toEqual(botId === "child" ? ["tab_overview"] : []);
      const codex = new CodexSession({
        cwd: dir, workerInstructions: "workers", instructions: "coord", resumeThread: null,
        model: null, workerModel: null, effort: null, restoredWorkers: [], extraTools: extras,
      });
      codex.start();
      const output = codex.receive(JSON.stringify({ id: 1, result: {} }));
      const start = output.flatMap(entry => entry.kind === "write" ? [entry.value] : [])
        .find(value => (value as { method?: string }).method === "thread/start") as { params: { dynamicTools: { name: string }[] } };
      expect(names(start.params.dynamicTools)).toEqual(expected);
    }
  });

  it("keeps the old Codex stamp exactly and accepts that existing thread", () => {
    const { dir, tools } = fixture();
    const threads = new CodexThreads(dir);
    const signature = managedSignature({ extraTools: tools.forBot("owner") });
    expect(signature).toBe(MANAGED_TOOL_SIGNATURE);
    expect(createHash("sha256").update(signature).digest("hex")).toBe("bb27bee25984ba0345e801de0daffbd0e261f4f34ca1d82f84d442f1650d8218");
    threads.markManaged("thread", "session");
    expect(threads.isManaged("session", "thread", { extraTools: [] })).toBe(true);
    const inventory = { extraTools: tools.forBot("child"), tabToolStamp: "first" };
    expect(threads.isManaged("session", "thread", inventory)).toBe(false);
    threads.markManaged("thread", "session", false, inventory);
    expect(threads.isManaged("session", "thread", inventory)).toBe(true);
    expect(threads.isManaged("session", "thread", { ...inventory, tabToolStamp: "second" })).toBe(false);
    expect(threads.isManaged("session", "thread")).toBe(false);
  });

  it("refuses unauthorized, unknown, invalid and oversized calls and filters worker effects", async () => {
    const { state, tools, invoke } = fixture();
    const approve = vi.fn(async () => true);
    for (const botId of ["owner", "other"]) await expect(tools.call(botId, "tab_overview", args, "coordinator", current, approve)).rejects.toThrow("unavailable");
    await expect(tools.call("child", "tab_unknown", args, "coordinator", current, approve)).rejects.toThrow("unavailable");
    await expect(tools.call("child", "tab_show", args, "worker", current, approve)).rejects.toThrow("unavailable");
    await expect(tools.call("child", "tab_write", args, "worker", current, approve)).rejects.toThrow("unavailable");
    await expect(tools.call("child", "tab_overview", { page: 1 }, "coordinator", current, approve)).rejects.toThrow("schema");
    const page = '字'.repeat(21840) + '"' + "abc";
    expect(Buffer.byteLength(JSON.stringify({ page }))).toBe(65536);
    await expect(tools.call("child", "tab_overview", { page: page + " " }, "coordinator", current, approve)).rejects.toThrow("64 KiB");
    expect(invoke).not.toHaveBeenCalled();
    await expect(tools.call("child", "tab_overview", { page }, "coordinator", current, approve)).resolves.toEqual({ ok: true });
    await expect(tools.call("child", "tab_overview", args, "worker", current, approve)).resolves.toEqual({ ok: true });
    await expect(tools.call("child", "tab_show", args, "coordinator", current, approve)).resolves.toEqual({ ok: true });
    expect(approve).not.toHaveBeenCalled();
    state.bound = false;
    await expect(tools.call("child", "tab_overview", args, "coordinator", current, approve)).rejects.toThrow("unavailable");
  });

  it("asks on the first installed write, persists for that hash, and asks every time while uninstalled", async () => {
    const { dir, state, options, tools, invoke } = fixture();
    const approve = vi.fn(async () => true);
    const write = (from = tools) => from.call("child", "tab_write", args, "coordinator", current, approve);
    await write();
    await write(new TabTools(dir, options));
    expect(approve).toHaveBeenCalledTimes(1);
    state.revision = "second";
    await write();
    expect(approve).toHaveBeenCalledTimes(2);
    state.installed = false;
    await write();
    await write();
    expect(approve).toHaveBeenCalledTimes(4);
    expect(approve).toHaveBeenNthCalledWith(1, expect.stringContaining("all write tools"));
    expect(approve).toHaveBeenNthCalledWith(2, expect.stringContaining("until the plugin is updated"));
    expect(approve).toHaveBeenNthCalledWith(3, expect.stringContaining("this time only"));
    expect(invoke).toHaveBeenCalledTimes(5);
  });

  it("expires the core approval card and refuses a late answer", async () => {
    vi.useFakeTimers();
    try {
      const { tools, invoke } = fixture();
      const card: { pick?: (index: number) => void } = {};
      const settleAppQuestion = vi.fn();
      const tabTool: NonNullable<BotOptions["tabTool"]> = (name, input, caller, isCurrent, approve) =>
        tools.call("child", name, input, caller, isCurrent, approve);
      const route = new RoutedWorkerTools({
        turn: { open: true }, shuttingDown: false, options: { approvalTimeoutMs: 50, tabTool },
        owner: {
          appNotice: (_text: string, _choices: unknown, callback: (index: number) => void) => { card.pick = callback; return "card"; },
          settleAppQuestion,
        },
      } as never);
      const refused = expect(route.tab("tab_write", args, "coordinator")).rejects.toThrow("declined");
      await vi.advanceTimersByTimeAsync(50);
      await refused;
      expect(card.pick).toBeTypeOf("function");
      card.pick?.(0);
      expect(settleAppQuestion).toHaveBeenCalledWith("card", { answer: "Approval expired" });
      expect(invoke).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("discards a denied or stale approval and drops a reply after rebinding", async () => {
    const { state, tools, invoke } = fixture();
    const write = (approve: () => Promise<boolean>) => tools.call("child", "tab_write", args, "coordinator", current, approve);
    await expect(write(async () => false)).rejects.toThrow("declined");
    await expect(write(async () => { state.revision = "second"; return true; })).rejects.toThrow("changed");
    await expect(write(async () => { state.bound = false; return true; })).rejects.toThrow("changed");
    expect(invoke).not.toHaveBeenCalled();
    state.bound = true;
    invoke.mockImplementationOnce(async () => { state.bound = false; return { ok: true }; });
    await expect(tools.call("child", "tab_show", args, "coordinator", current, async () => true)).rejects.toThrow("changed");
  });
});


it("the coordinator of a plugin turn cannot use its bot's tab tool", async () => {
  const { tools, invoke } = fixture();
  const route = new RoutedWorkerTools({
    turn: { open: true, plugin: "plugin" }, shuttingDown: false,
    options: { tabTool: (name, args, caller, current, approve) => tools.call("child", name, args, caller, current, approve) },
  } as ConstructorParameters<typeof RoutedWorkerTools>[0]);
  await expect(route.tab("tab_overview", args, "coordinator")).rejects.toThrow("unavailable");
  expect(invoke).not.toHaveBeenCalled();
});

it("refuses to remember an installed grant if the plugin becomes uninstalled during the approval", async () => {
  const { tools, invoke, state } = fixture();
  const write = (approve: () => Promise<boolean>) => tools.call("child", "tab_write", args, "coordinator", current, approve);
  await expect(write(async () => { state.installed = false; return true; })).rejects.toThrow("installation changed");
  expect(invoke).not.toHaveBeenCalled();
  state.installed = true;
  const approve = vi.fn(async () => true);
  await write(approve);
  expect(approve).toHaveBeenCalledOnce();
});

it("reports a write that already completed even when its binding changed, and logs host failures", async () => {
  const { tools, invoke, state, options } = fixture();
  invoke.mockImplementationOnce(async () => { state.bound = false; return { ok: true }; });
  await expect(tools.call("child", "tab_write", args, "coordinator", current, async () => true)).resolves.toEqual({ completed: true });
  expect(invoke).toHaveBeenCalledOnce();
  expect(options.log).toHaveBeenCalledWith(expect.stringContaining("completed after"));
  state.bound = true;
  invoke.mockRejectedValueOnce(new Error("private plugin error"));
  await expect(tools.call("child", "tab_overview", args, "coordinator", current, async () => true)).rejects.toThrow("could not complete");
  expect(options.log).toHaveBeenLastCalledWith(expect.stringContaining("failed in the plugin host"));
});

it("ignores display changes in the stamp, and disambiguates colliding names within Claude's wire limit", () => {
  const { dir, options } = fixture();
  let display = { title: "Progress", pinned: false, createdAt: 1 };
  const declaration = tool("a".repeat(40), "read");
  const offered = { declaration, revision: "first", owner: "owner" };
  const tools = new TabTools(dir, { ...options, offered: () => [
    { ...offered, plugin: "first", row: { ...row, ...display } },
    { ...offered, plugin: "second", row: { ...row, ...display } },
  ] });
  const names = tools.forBot("child").map(tool => tool.name);
  expect(new Set(names).size).toBe(2);
  expect(names[0]).toBe(`tab_${declaration.name}`);
  expect(`mcp__botling__${names[1]}`).toHaveLength(64);
  const before = tools.stamp("child");
  display = { title: "Updated", pinned: true, createdAt: 2 };
  expect(tools.stamp("child")).toBe(before);
  expect(tools.forBot("child").map(tool => tool.name)).toEqual(names);
  offered.revision = "second";
  expect(tools.stamp("child")).not.toBe(before);
});

it.each([{ pattern: "^(a+)+$" }, { patternProperties: { "^(a+)+$": {} } }])(
  "rejects regex keywords at any depth in a tab tool schema", (regex) => {
    expect(tabInputValidator({ type: "object", properties: { page: { type: "string", ...regex } } })).toBeNull();
    expect(tabInputValidator(inputSchema)).not.toBeNull();
  },
);

it("checks a referenced definition under the own JSON key __proto__", () => {
  const schema = {
    type: "object",
    properties: { page: { $ref: "#/$defs/__proto__" } },
    $defs: { ["__proto__"]: { type: "string", pattern: "^safe$" } },
  };
  expect(tabInputValidator(schema)).toBeNull();
});

it("allows pattern as a property or definition name", () => {
  const validator = tabInputValidator({
    type: "object",
    properties: { pattern: { type: "string" }, page: { $ref: "#/$defs/pattern" } },
    required: ["pattern", "page"],
    $defs: { pattern: { type: "string" } },
    definitions: { patternProperties: { type: "number" } },
  });
  expect(validator?.safeParse({ pattern: "text", page: "index" }).success).toBe(true);
  expect(validator?.safeParse({ pattern: 123, page: "index" }).success).toBe(false);
});
