// HeadAdapter: the questions `core/bot` used to ask with `instanceof <X>Head`, answered by the three real head
// classes (built, never started). Each row is what the old `instanceof` logic implied for that engine.
import { describe, expect, it } from "vitest";
import { AgyAcpHead } from "../../src/core/agent/agy-acp-head";
import { CodexHead, CodexThreads } from "../../src/core/agent/codex";
import { ClaudeHead } from "../../src/core/agent/head";
import { HEAD_CAPABILITIES, type HeadAdapter } from "../../src/core/agent/head-adapter";
import { tempDir } from "../helpers";

const handlers = { onItem() {}, onExit() {} };

function heads(): Record<"claude" | "codex" | "agy", HeadAdapter> {
  const dir = tempDir("head-adapter");
  const claudeConfig = { command: "never-spawned", cwd: dir, sessionId: "c", resume: false, allowedTools: [] };
  return {
    claude: new ClaudeHead(claudeConfig, handlers),
    codex: new CodexHead({ command: "never-spawned", cwd: dir, sessionId: "x", resume: false, threads: new CodexThreads(dir), instructions: "Coordinator", workerInstructions: "Worker" }, handlers),
    agy: new AgyAcpHead({ command: "never-spawned", cwd: dir, sessionId: "a", resume: false }, handlers),
  };
}

describe("HeadAdapter: capability table per class", () => {
  const all = heads();
  // site (old instanceof) → question → member: expected value per engine
  const rows: { member: string; claude: unknown; codex: unknown; agy: unknown; read: (head: HeadAdapter) => unknown }[] = [
    // turn-control canSteer / steerInto / group hearNow: AgyAcpHead → refuse, CodexHead → turn/steer, else stdin
    { member: "capabilities.steer", claude: "stdin", codex: "turn-steer", agy: "none", read: (head) => head.capabilities.steer },
    // turn-control canPause: engine claude → any turn; CodexHead → conducted work only; agy never
    { member: "capabilities.pause", claude: "any", codex: "conducted", agy: "never", read: (head) => head.capabilities.pause },
    // turn-control offerInsert / withdrawInsert: AgyAcpHead only
    { member: "capabilities.insertAtToolResult", claude: false, codex: false, agy: true, read: (head) => head.capabilities.insertAtToolResult },
    // bot/head ensureHead: `!(head instanceof AgyAcpHead)` records the pid in the ledger
    { member: "capabilities.registersOwnPid", claude: false, codex: false, agy: true, read: (head) => head.capabilities.registersOwnPid },
    // restart restartEntries: `bot.head instanceof CodexHead && !restartTurn` is an unconfirmed delivery
    { member: "capabilities.confirmsRestartTurn", claude: false, codex: true, agy: false, read: (head) => head.capabilities.confirmsRestartTurn },
    // the optional methods exist only where the old code needed the class
    { member: "steer()", claude: false, codex: true, agy: false, read: (head) => typeof head.steer === "function" },
    { member: "offerInsert()", claude: false, codex: false, agy: true, read: (head) => typeof head.offerInsert === "function" },
    { member: "withdrawInsert()", claude: false, codex: false, agy: true, read: (head) => typeof head.withdrawInsert === "function" },
    { member: "groupConfirmedGone()", claude: false, codex: false, agy: true, read: (head) => typeof head.groupConfirmedGone === "function" },
    // bot/workers pluginWorkerPort: `head instanceof CodexHead` → `head.session.core` (Antigravity's comes with its start: agy-plugin-workers.test.ts)
    { member: "session.core", claude: false, codex: true, agy: false, read: (head) => !!head.session?.core },
    // restart restartEntries: Codex's restart facts, claude's launch config
    { member: "restartWorkers", claude: false, codex: true, agy: false, read: (head) => Array.isArray(head.restartWorkers) },
    { member: "nativeConfig", claude: true, codex: false, agy: false, read: (head) => head.nativeConfig !== undefined },
  ];
  for (const row of rows) {
    it(`${row.member}`, () => {
      expect({ claude: row.read(all.claude), codex: row.read(all.codex), agy: row.read(all.agy) }).toEqual({ claude: row.claude, codex: row.codex, agy: row.agy });
    });
  }

  it("names the engine, and the table row is the one the class carries", () => {
    for (const engine of ["claude", "codex", "agy"] as const) {
      expect(all[engine].engine).toBe(engine);
      expect(all[engine].capabilities).toBe(HEAD_CAPABILITIES[engine]);
    }
  });

  it("a head that was never started reports no process, not running, and a retiring state only for Antigravity", () => {
    for (const head of Object.values(all)) {
      expect(head.running).toBe(false);
      expect(head.pid).toBe(-1);
    }
    expect(all.agy.retiring).toBe(false);
    expect(all.agy.groupConfirmedGone?.()).toBe(true);
    expect(all.claude.retiring).toBeUndefined();
    expect(all.codex.retiring).toBeUndefined();
  });

  it("Antigravity takes the bot's rules too (nothing to do): taking one back hands every running head the new list", () => {
    expect(() => (all.agy as AgyAcpHead).allow([])).not.toThrow();
  });

  it("claude's nativeConfig is the config it was launched with", () => {
    expect(all.claude.nativeConfig).toBe((all.claude as ClaudeHead).config);
  });
});
