import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { HeadConfig, HeadHandlers } from "../../src/core/agent/head";
import { appTools, workerAppTools } from "../../src/core/app-tools/registry";
import { loadProjects } from "../../src/core/store/workspace";
import { Command, MessageView } from "../../src/contract";
import { Core } from "../../src/core/server";
import { saveProjectRow } from "../../src/core/projects";
import { tempDir } from "../helpers";

vi.mock("../../src/core/agent/head", async (original) => {
  const { HEAD_CAPABILITIES } = await import("../../src/core/agent/head-adapter");
  return {
    ...await original<typeof import("../../src/core/agent/head")>(),
    ClaudeHead: class {
        readonly capabilities = HEAD_CAPABILITIES.claude;
      readonly engine = "claude";
      readonly pid = 0;
      readonly exited = Promise.resolve();
      readonly completionDependencies = [];
      running = false;
      constructor(readonly config: HeadConfig, readonly handlers: HeadHandlers) {}
      start() { this.running = true; }
      send() {}
      interrupt() {}
      gone() { return !this.running; }
      finish() {
        if (!this.running) return;
        this.running = false;
        this.handlers.onExit({ code: 0, signal: null, stderr: "", expected: true, silent: false });
      }
      async terminate() { this.finish(); return { killed: [], forced: false }; }
    },
  };
});

async function setup(appDataScope = false) {
  const id = randomUUID().toUpperCase();
  const dataDir = tempDir("workflow-data");
  const folder = appDataScope ? dataDir : tempDir("workflow-project");
  saveProjectRow(dataDir, { id, name: "Project", folder, avatar: "circle" });
  const core = new Core({ dataDir, headConfig(profile, config) { return { ...config, cwd: profile.folder, command: "/never-spawn", allowedTools: [] }; }, emit() {}, deferStartup: true,
    routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
  const send = (input: object) => core.handle(Command.parse(input), new AbortController().signal);
  await send({ type: "boot.commit" });
  const request = () => ({ type: "workflow.start", botId: id, goal: "Compare results", requestId: randomUUID() });
  return { id, core, dataDir, send, request };
}

describe("workflow.start", () => {
  it("replays a request once, adds one parent card, and sends the parent context", async () => {
    const { id, core, send, request } = await setup();
    try {
      const parent = core.bots.get(id)!;
      parent.appNotice("Compare the two runs.");
      const input = request();
      const [first, replay] = await Promise.all([send(input), send(input)]);
      expect(replay).toEqual(first);
      const subs = core.profiles.filter(profile => profile.parent === id);
      expect(subs).toHaveLength(1);
      expect(parent.lines().filter(line => line.workflow?.subBotId === subs[0]!.id)).toHaveLength(1);
      const initial = core.bots.get(subs[0]!.id)!.lines().find(line => line.role === "user");
      expect(initial?.text).toContain(JSON.stringify("Compare the two runs."));
      await send(request());
      await send(request());
      await expect(send(request())).rejects.toThrow(/3.*workflow/i);
    } finally { await core.shutdown(); }
  });

  it("refuses to fork a workspace inside app data", async () => {
    const { core, send, request, id } = await setup(true);
    try {
      await expect(send(request())).rejects.toThrow(/app data/i);
      expect(core.profiles.some(profile => profile.parent === id)).toBe(false);
    } finally { await core.shutdown(); }
  });
});

describe("workflow coordinator tools", () => {
  it("advertises finish only to a workflow coordinator on each provider", () => {
    for (const engine of ["claude", "codex", "agy"] as const) {
      expect(appTools(engine, { workflow: true }).map(tool => tool.name)).toContain("app_workflow_finish");
      expect(appTools(engine).map(tool => tool.name)).not.toContain("app_workflow_finish");
      expect(workerAppTools(engine).map(tool => tool.name)).not.toContain("app_workflow_finish");
    }
  });

  it("rejects the ninth handoff, then stops the workers and head and publishes the summary", async () => {
    const { id, core, dataDir, send, request } = await setup();
    try {
      const parent = core.bot(id);
      await expect(parent.botTool("app_workflow_finish", { summary: "No" })).rejects.toThrow(/workflow coordinator/i);
      const start = request();
      await send(start);
      const bot = [...core.bots.values()].find(candidate => candidate.profile.parent === id)!;
      await vi.waitFor(() => expect(bot.turn?.sent).toBe(true));
      const head = bot.head!;
      expect(head.engine).toBe("claude");
      const handlers = Reflect.get(head, "handlers") as HeadHandlers;
      const tool = handlers.onAppTool!;
      await Promise.all(Array.from({ length: 8 }, (_, n) => tool("app_handoff", { name: `Step ${n}`, instructions: "Read results.", group: "different" })));
      await expect(tool("app_handoff", { instructions: "Extra step." })).rejects.toThrow(/8 active workers/);
      expect(bot.view().subagentRows.filter(row => row.status === "running")).toHaveLength(8);
      expect(bot.view().subagentRows.every(row => row.group?.title === bot.profile.name)).toBe(true);

      await expect(bot.botTool("app_workflow_finish", { summary: "No" }, "worker")).rejects.toThrow(/workflow coordinator/i);
      await expect(tool("app_workflow_finish", {})).rejects.toThrow(/4 KB/);
      await expect(tool("app_workflow_finish", { summary: "比".repeat(1365) })).rejects.toThrow(/4 KB/);
      await expect(tool("app_workflow_finish", { summary: "Compared both runs." })).resolves.toEqual({ finished: true });
      expect(head.running).toBe(false);
      expect(bot.view().working).toBe(false);
      expect(bot.view().subagentRows.every(row => row.status === "stopped")).toBe(true);
      expect(bot.profile.workflow).toMatchObject({ endedAt: expect.any(Number), outcome: "completed" });
      expect(loadProjects(dataDir).projects.find(row => row.id === bot.id)?.workflow).toEqual(bot.profile.workflow);
      const cards = parent.lines().filter(line => line.workflow?.subBotId === bot.id);
      expect(cards).toHaveLength(1);
      expect(MessageView.parse(parent.messageView(cards[0]!)).workflow?.summary).toBe("Compared both runs.");
      expect(parent.lines().filter(line => line.sourceID === bot.id)).toHaveLength(1);
      await send(start);
      expect(parent.lines().filter(line => line.workflow?.subBotId === bot.id)).toHaveLength(1);
    } finally { await core.shutdown(); }
  });
});
