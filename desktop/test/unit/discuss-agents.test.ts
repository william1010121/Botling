// /discuss rooms and app-managed workers: a room is no place to move a worker to. Same fixture as agent-move-server.test.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Core } from "../../src/core/server";
import { Bot } from "../../src/core/bot";
import { saveProjectRow } from "../../src/core/projects";
import { Layout } from "../../src/core/store/workspace";
import { INDEX_FORMAT, subagentFileName } from "../../src/core/store/subagent-store";
import { tempDir } from "../helpers";

const PROJECT = "98BDBF26-850C-4521-AEB4-CCF9073E8BD0";
const OTHER = "C0FFEE00-0000-4000-8000-000000000009";
const WORKER = "task-worker-1";

function open() {
  const dir = tempDir("discuss-agents");
  const folder = tempDir("discuss-agents-project");
  mkdirSync(join(folder, ".bot"), { recursive: true });
  writeFileSync(Layout.settings(dir), JSON.stringify({ agentMoves: true }));
  saveProjectRow(dir, { id: PROJECT, name: "botling", folder, avatar: "triangle" });
  saveProjectRow(dir, { id: OTHER, name: "Helper", folder, avatar: "square", job: "helps" });
  const store = Layout.bot(dir, PROJECT);
  mkdirSync(join(store, "subagents"), { recursive: true });
  writeFileSync(join(store, "bot.json"), JSON.stringify({ engine: "codex", heads: { engines: ["codex"] } }));
  writeFileSync(join(store, "subagents.json"), JSON.stringify({ format: INDEX_FORMAT, subagents: [
    { id: WORKER, description: "Research the API", prompt: "Find the endpoints", status: "completed", background: true, startedAt: 800_000_000, endedAt: 800_000_100, type: "codex-worker",
      result: "Found 3 endpoints.", execution: { run: 1, ownerSessionId: "coord", threadId: "th-1", turnId: null }, stepCount: 1, toolCount: 1 },
  ] }));
  writeFileSync(join(store, "subagents", subagentFileName(WORKER)), JSON.stringify({ k: "step", step: { id: "s1", kind: "tool", tool: "Bash", title: "curl /api", done: true } }) + "\n");
  return new Core({ dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true, routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
}
const bots = (core: Core): Map<string, Bot> => (core as any).bots;
afterEach(() => { vi.restoreAllMocks(); });

describe("a discussion room and a worker", () => {
  it("is not one of the places a worker can move to, while an ordinary bot still is", async () => {
    const core = open();
    try {
      const { subBotId } = core.discussSubBot(PROJECT);
      const targets = core.agentTargets(PROJECT, WORKER).targets;
      expect(targets.map((target) => target.botId)).toContain(OTHER);
      expect(targets.map((target) => target.botId)).not.toContain(subBotId);
      expect(targets.map((target) => target.name)).not.toContain("Discuss");
    } finally { await core.shutdown(); }
  });

  it("refuses a move to it before anything is moved or told: the worker stays, the room hears nothing", async () => {
    const relays: string[] = [];
    vi.spyOn(Bot.prototype, "relay").mockImplementation(function (this: Bot) { relays.push(this.id); return { messageId: "m", turnId: "t" } as any; });
    const core = open();
    try {
      const { subBotId } = core.discussSubBot(PROJECT);
      const room = bots(core).get(subBotId)!;
      const said: string[] = [];
      vi.spyOn(room, "appNotice").mockImplementation(((text: string) => { said.push(text); return "n"; }) as never);
      vi.spyOn(room, "queueNote").mockImplementation((text: string) => { said.push(text); });
      await expect(core.moveAgent(PROJECT, WORKER, { kind: "bot", botId: subBotId })).rejects.toMatchObject({ code: "conflict", message: "A discussion room takes no workers." });
      const rows = core.snapshot().bots.find((bot) => bot.id === PROJECT)!.subagentRows;
      expect(rows.map((row) => row.id)).toContain(WORKER);
      expect(core.snapshot().bots.find((bot) => bot.id === subBotId)!.subagentRows).toEqual([]);
      expect(relays).toEqual([]);
      expect(said).toEqual([]);
    } finally { await core.shutdown(); }
  });
});
