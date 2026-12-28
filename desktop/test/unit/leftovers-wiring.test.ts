// Where the leftover sweep is wired in (process/leftovers.ts): each engine's worker commands get the mark, and the
// Core gives the sweep the process groups it still runs.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ heads: [] as any[], bridges: [] as unknown[][], swept: [] as { liveGroups(): number[] }[] }));
vi.mock("../../src/core/process/leftovers", async (original) => ({
  ...await original<typeof import("../../src/core/process/leftovers")>(), configureLeftovers: (options: { liveGroups(): number[] }) => { fixture.swept.push(options); }, scheduleStartupSweep() {},
}));
vi.mock("../../src/core/agent/codex", async (original) => ({
  ...await original<typeof import("../../src/core/agent/codex")>(),
  CodexHead: class { pid = 0; answer() {} async terminate() {} constructor(readonly config: any) { fixture.heads.push(this); } },
}));
vi.mock("../../src/core/agent/agy-mcp", async (original) => ({
  ...await original<typeof import("../../src/core/agent/agy-mcp")>(),
  AgyMcpBridge: class { attach?: unknown; constructor(...args: unknown[]) { fixture.bridges.push(args); } async start() { return {}; } },
}));

import { AgyAcpHead } from "../../src/core/agent/agy-acp-head";
import { AgyAcpAdapter } from "../../src/core/agent/agy-workers";
import { CodexThreads } from "../../src/core/agent/codex";
import { Bot } from "../../src/core/bot";
import { MARK_ENV, workerMark } from "../../src/core/process/leftovers";
import { ProcessLedger } from "../../src/core/process/ledger";
import { botPrompts } from "../../src/core/prompts";
import { mainProfile } from "../../src/core/store/workspace";
import { startCoreInProcess } from "../helpers/core-in-process";
import { tempDir } from "../helpers";

afterEach(() => { fixture.heads.length = fixture.bridges.length = fixture.swept.length = 0; vi.restoreAllMocks(); });

describe("the mark reaches a worker's commands", () => {
  it("Codex: the worker head's environment keeps it", async () => {
    const folder = tempDir("leftover-codex");
    const bot = new Bot({ profile: mainProfile(folder), deferStartup: true, ledger: { record() {}, forget() {} } as any,
      headConfig(_p, c) { return { ...c, command: "/never-spawn", cwd: folder, allowedTools: [] }; },
      codexConfig(_p, c) { return { command: "/never-spawn", cwd: folder, threads: new CodexThreads(join(folder, "threads")), sessionId: c.sessionId, resume: c.resume, model: c.codexModel, effort: c.effort, instructions: c.systemPrompt, workerInstructions: null }; },
      prompts: (e, heads) => botPrompts({ profile: mainProfile(folder), engine: e, heads }),
      emit() {}, log() {}, idleMs: 600000, approvalTimeoutMs: 1000, interruptGraceMs: 10 });
    try {
      const adapter = (bot as any).workers.foreignAdapter("codex", () => "owner", () => {});
      adapter.factory({ acpHome: folder, cwd: folder, env: { [MARK_ENV]: "t.w1" }, sessionId: "s", resume: false, workerNotify() {} }, { onItem() {}, onExit() {} });
      expect(fixture.heads.at(-1).config.env[MARK_ENV]).toBe("t.w1");
    } finally { await bot.shutdown({ tidy: false }).catch(() => {}); }
  });

  it("Antigravity: a worker run's configuration carries its mark", () => {
    const folder = tempDir("leftover-agy");
    let seen: any;
    const adapter = new AgyAcpAdapter({ command: "", cwd: folder, acpHome: folder, sessionId: "s", resume: false }, (config) => {
      seen = config;
      return { start() {}, send() {}, answer() {}, async terminate() { return { killed: [], forced: false }; } };
    });
    try { adapter.start({ id: "w1", engine: "agy", run: 1, engineData: {} } as any, "go", { emit() {} } as any); } catch { /* only its configuration is read */ }
    expect(seen.env[MARK_ENV]).toBe(workerMark("w1"));
  });

  it.each([[true, { [MARK_ENV]: "t.w1" }], [false, {}]])("Antigravity: a head (worker: %s) hands its bridge that much for commands", async (worker, expected) => {
    const head = new AgyAcpHead({ command: "never-spawned", cwd: "/owned", acpHome: tempDir("leftover-head"), sessionId: "s", resume: false, worker, env: { [MARK_ENV]: "t.w1", OTHER: "1" } }, { onItem() {}, onExit() {} });
    await (head as any).connectTools("/owned", "/owned/home", "/helper");
    expect(fixture.bridges.at(-1)!.at(-1)).toEqual(expected);
  });

  it("Antigravity: the bridge's commands run with it", async () => {
    const { AgyMcpBridge } = await vi.importActual<typeof import("../../src/core/agent/agy-mcp")>("../../src/core/agent/agy-mcp");
    const folder = tempDir("leftover-bridge");
    mkdirSync(join(folder, "profile"));
    const bridge = new AgyMcpBridge(folder, join(folder, "profile"), undefined, undefined, undefined, () => false, undefined, [], undefined, undefined, undefined, {}, [], true, undefined, undefined, { [MARK_ENV]: "t.w1" });
    expect((bridge as any).commandEnvironment()[MARK_ENV]).toBe("t.w1");
    // A command itself runs on macOS only.
    if (process.platform === "darwin") expect(JSON.stringify(await (bridge as any).command(`printf 'mark=%s' "$${MARK_ENV}"`, true))).toContain("mark=t.w1");
  });
});

describe("the process groups the app still runs", () => {
  it("are the ledger's", () => {
    const ledger = new ProcessLedger(join(tempDir("leftover-ledger"), "pids.json"), { exec: () => "Thu Dec 24 19:07:33 2026\n" } as any);
    ledger.record(4242);
    expect(ledger.groups()).toEqual([4242]);
  });

  it("are what the Core gives the sweep", async () => {
    vi.spyOn(ProcessLedger.prototype, "groups").mockReturnValue([4242]);
    const core = startCoreInProcess({ dataDir: tempDir("leftover-core"), engine: "fake" });
    try {
      expect(fixture.swept).toHaveLength(1);
      expect(fixture.swept[0]!.liveGroups()).toEqual([4242]);
    } finally { await core.stop(); }
  });
});
