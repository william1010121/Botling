// A plugin's worker on an Antigravity bot (`pluginWorkerPort` through the ACP head's own core), as on a Codex bot
// (orchestration-heard.test.ts): the real Core and heads, an offline ACP peer and the fake claude for the worker.
import { afterEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { coreProcessOptions } from "../../src/core/core-process";
import { Core } from "../../src/core/server";
import { mainProfile } from "../../src/core/store/workspace";
import { desktop, fakeCli, tempDir } from "../helpers";
import { pluginRequest } from "../helpers/typed-fakes-d";

vi.mock("../../src/core/agent/agy-acp-verify", async (actual) => ({
  ...await actual<typeof import("../../src/core/agent/agy-acp-verify")>(), verifyAcpRuntime() {},
}));
vi.mock("../../src/core/agent/agy-mcp", async (actual) => ({
  ...await actual<typeof import("../../src/core/agent/agy-mcp")>(), verifyAgyFileHelper() {},
}));

/** The id chart-agy.mjs gives its conversation at session/new: never the one the app made up before it. */
const CONVERSATION = "11111111-2222-4333-8444-555555555555";
const within = { timeout: 10_000 };
const cores: Core[] = [];
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const core of cores.splice(0)) await core.shutdown(); });

function open() {
  const dir = tempDir("agy-plugin-workers");
  const wire = join(dir, "acp.jsonl"), command = join(dir, "agy"), heard = join(dir, "worker-input.jsonl"), gate = join(dir, "answer");
  vi.stubEnv("FAKE_CLAUDE_INPUT", heard);
  writeFileSync(command, `#!/bin/sh\nwhile [ ! -e "${gate}" ]; do sleep 0.02; done\nexec "${process.execPath}" "${join(desktop, "test", "fixtures", "chart-agy.mjs")}" "${wire}"\n`, { mode: 0o700 });
  const home = mainProfile(dir).storeDir, folder = join(dir, "plugins", "design-duel");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "bot.json"), JSON.stringify({ engine: "agy", heads: { engines: ["agy"] } }));
  mkdirSync(join(folder, "dist"), { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "design-duel", displayName: "Duel", version: "1.0.0", engines: { ccb: "^2.0.0" }, ccb: { host: "dist/host.mjs", permissions: ["orchestrate", "exec", "files", "bots"] } }));
  writeFileSync(join(folder, "dist", "host.mjs"), "export function activate() {}");
  const fake = coreProcessOptions({ dataDir: dir, outDir: dir, emit() {}, log() {}, node: null, sealer: null, app: null,
    env: { BOTLING_AGENT: "fake", BOTLING_FAKE_CLI: fakeCli, BOTLING_AGY_ACP_PATH: "" } });
  const core = new Core({
    dataDir: dir, headConfig: fake.headConfig, emit() {}, deferStartup: true,
    agyConfig: (_profile, config) => ({ ...config, command, transport: "acp", acpHome: join(dir, "acp") }),
    plugins: { node: null, hostScript: "", sealer: null, builtIns: join(dir, "builtin") }, pluginCapability: () => true,
    routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0,
  });
  cores.push(core);
  const main = [...core.bots.values()].find((bot) => bot.profile.role === "main")!;
  expect(main.engine).toBe("agy");
  const host = core.plugins.hostFor("design-duel");
  vi.spyOn(host, "runs").mockImplementation((name) => name === "design-duel");
  const told = vi.spyOn(host, "deliver").mockReturnValue(true);
  const ask = <T>(method: string, params: Record<string, unknown>) => pluginRequest(core.plugins, method, { plugin: "design-duel", ...params }) as Promise<T>;
  return {
    main, ask, start: (instructions: string) => ask<{ taskId: string }>("workers.start", { bot: "main", instructions, model: "sonnet" }),
    view: (id: string) => main.workers.workerViews.get(id),
    reports: () => told.mock.calls.filter(([event]) => event === "workerReport").map(([, data]) => data as { taskId: string; run: number; report: string }),
    /** ACP answers from here on: it names the conversation now, not while a worker is still being started. */
    named: async () => { writeFileSync(gate, ""); await vi.waitFor(() => expect(main.session.sessionId).toBe(CONVERSATION), within); },
    /** The worker read its task: a message now goes into that run, not before it. */
    atWork: () => vi.waitFor(() => expect(existsSync(heard) ? readFileSync(heard, "utf8") : "").toContain("/slow preview"), within),
    prompts: () => (existsSync(wire) ? readFileSync(wire, "utf8") : "").split("\n").slice(0, -1).map((line) => JSON.parse(line) as { type: string; text: string })
      .filter((row) => row.type === "prompt").map((row) => row.text),
  };
}

it("starts a plugin's worker on a sleeping Antigravity bot, takes its messages and reports back to the plugin and the bot", async () => {
  const t = open();
  // The plugin behind each report turn: such a turn is checked as that plugin's (M7-O05).
  const behind: unknown[] = [], turns = t.main.turns, began = turns.reportBegan;
  vi.spyOn(turns, "reportBegan").mockImplementation(() => { behind.push(t.main.turn?.plugin); began.call(turns); });

  const { taskId } = await t.start("/slow preview");
  const provisional = t.view(taskId)?.ownerSessionId;
  expect(t.view(taskId)).toMatchObject({ adapter: "claude-process", status: "running", engineData: { model: "sonnet", pluginStarted: true }, startedBy: { plugin: "design-duel" } });

  // ACP names the conversation only now: the worker started before stays this conversation's.
  await t.named();
  expect(provisional).not.toBe(CONVERSATION);
  expect(t.view(taskId)?.ownerSessionId).toBe(CONVERSATION);
  expect(t.main.headRun.sessionHoldsWork()).toBe(true);
  expect(t.main.head?.session?.core.listWorkers().map((worker) => worker.id)).toEqual([taskId]);

  await t.atWork();
  expect(await t.ask("workers.send", { taskId, message: "bluer please" })).toMatchObject({ run: 1, how: "steered" });
  await vi.waitFor(() => expect(t.reports()).toEqual([expect.objectContaining({ taskId, botId: t.main.id, run: 1, startedBy: "design-duel", report: expect.stringContaining("You said: bluer please") })]), within);
  await vi.waitFor(() => expect(t.prompts().join("\n")).toContain(`<app_task_result task_id="${taskId}" run="1"`), within);
  expect(behind[0]).toBe("design-duel");

  // Its next run, once the bot has been handed the report (as with Codex: until then it is refused).
  await vi.waitFor(async () => expect(await t.ask("workers.send", { taskId, message: "second round" })).toMatchObject({ run: 2, how: "newRun" }), within);
  await vi.waitFor(() => expect(t.reports().at(-1)).toMatchObject({ taskId, run: 2, report: expect.stringContaining("second round") }), within);
}, 60_000);

it("moves every worker started before the id to it, and leaves another conversation's where it was", async () => {
  const t = open();
  const ids = [(await t.start("/slow one")).taskId, (await t.start("/slow two")).taskId];
  const records = t.main.head!.session!.core["records"];
  records.set("old", { ...structuredClone(records.get(ids[0]!)!), id: "old", ownerSessionId: "another-conversation", status: "done", processes: [] });
  await t.named();
  expect(ids.map((id) => t.view(id)?.ownerSessionId)).toEqual([CONVERSATION, CONVERSATION]);
  expect(records.get("old")?.ownerSessionId).toBe("another-conversation");
}, 60_000);

it("stops a plugin's worker started before the conversation had its id, with no report", async () => {
  const t = open();
  const { taskId } = await t.start("/slow preview");
  await t.named();
  expect(await t.ask("workers.cancel", { taskId })).toEqual({ stopped: true });
  expect(t.view(taskId)).toMatchObject({ status: "stopped" });
  expect(t.reports()).toEqual([]);
  expect(t.prompts()).toEqual([]);
}, 60_000);
