import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RailWorkerList } from "../../src/renderer/RailWorkers";
import { markViewed, railWorkers, UNREAD_FOR_MS, type RailMarks } from "../../src/renderer/rail-workers";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mentionNames } from "../../src/renderer/payload";
import { profilePaths } from "../../src/core/prompts";
import { historicalChatNote } from "../../src/core/prompt-arch/notes";
import { failWorkflow, finishWorkflow } from "../../src/core/server/workflow";
import { WORKFLOW_FINISH_TOOL } from "../../src/contract/workflow";
import { projectFolderName } from "../../src/core/claude-files";
import { workflowWorkerPolicy } from "../../src/core/bot/workflow";
import type { Bot } from "../../src/core/bot";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { CodexThreads, type CodexHeadConfig } from "../../src/core/agent/codex";
import { headArguments, type HeadConfig, type HeadHandlers } from "../../src/core/agent/head";
import { headsJSON, singleHead } from "../../src/core/heads";
import { BotStore } from "../../src/core/store/bot-store";
import { appTools, workerAppTools } from "../../src/core/app-tools/registry";
import { Layout, loadProjects } from "../../src/core/store/workspace";
import { Command, MessageView, type Event } from "../../src/contract";
import { Core, type CoreOptions } from "../../src/core/server";
import { updateFolder } from "../../src/core/self-update";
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
      get nativeConfig() { return this.config; }
      start() { this.running = true; }
      readonly send = vi.fn();
      interrupt() {}
      gone() { return !this.running; }
      finish(expected = true, stderr = "", silent = false) {
        if (!this.running) return;
        this.running = false;
        this.handlers.onExit({ code: stderr ? 1 : 0, signal: null, stderr, expected, silent });
      }
      async terminate() { this.finish(); return { killed: [], forced: false }; }
    },
  };
});

vi.mock("../../src/core/agent/codex", async (original) => {
  const { HEAD_CAPABILITIES } = await import("../../src/core/agent/head-adapter");
  return {
    ...await original<typeof import("../../src/core/agent/codex")>(),
    CodexHead: class {
      readonly capabilities = HEAD_CAPABILITIES.codex;
      readonly engine = "codex";
      readonly pid = 0;
      readonly exited = Promise.resolve();
      readonly send = vi.fn();
      running = false;
      constructor(readonly config: CodexHeadConfig) {}
      start() { this.running = true; }
      interrupt() {}
      gone() { return !this.running; }
      finish() { this.running = false; }
      async terminate() { this.finish(); return { killed: [], forced: false }; }
    },
  };
});

async function setup(appDataScope = false, alias = false, engine: "claude" | "codex" = "claude",
  beforeBoot?: (dataDir: string, parent: { id: string; folder: string }) => CoreOptions["app"]) {
  const id = randomUUID().toUpperCase();
  const dataDir = tempDir("workflow-data");
  const claudeConfig = join(dataDir, "claude");
  const folder = appDataScope ? dataDir : tempDir("workflow-project");
  const siblingId = randomUUID().toUpperCase();
  const parentFolder = alias ? join(tempDir("workflow-alias"), "alias") : folder;
  if (alias) symlinkSync(folder, parentFolder, "dir");
  mkdirSync(join(folder, ".bot"), { recursive: true });
  saveProjectRow(dataDir, { id, name: "Project", folder: parentFolder, avatar: "circle" });
  saveProjectRow(dataDir, { id: siblingId, name: "Other", folder: tempDir("other-project"), avatar: "circle" });
  if (engine === "codex") {
    const settings = new BotStore(Layout.bot(dataDir, id));
    settings.saveSetting("engine", engine);
    settings.saveSetting("heads", headsJSON(singleHead(engine)));
  }
  const events: Event[] = [];
  const app = beforeBoot?.(dataDir, { id, folder: parentFolder });
  const core = new Core({ dataDir, app, engineModels: async () => ({ status: "ready", models: [], source: "fixture", message: "" }), headConfig(profile, config) { return { ...config, cwd: profile.folder, command: "/never-spawn", allowedTools: [], env: { CLAUDE_CONFIG_DIR: claudeConfig } }; },
    codexConfig(profile, c, threads) { return { ...c, command: "/never-spawn", cwd: profile.folder, threads, instructions: c.systemPrompt }; },
    emit(message) { if ("event" in message) events.push(message.event); }, deferStartup: true,
    routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
  const send = (input: object) => core.handle(Command.parse(input), new AbortController().signal);
  await send({ type: "boot.commit" });
  const request = () => ({ type: "workflow.start", botId: id, goal: "Compare results", requestId: randomUUID() });
  const writeTranscript = (cwd: string, sessionId: string) => {
    const directory = join(claudeConfig, "projects", projectFolderName(realpathSync.native(cwd)));
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, sessionId.toLowerCase() + ".jsonl"), "{}\n");
  };
  return { id, siblingId, core, dataDir, send, request, folder: parentFolder, writeTranscript, events };
}

describe("Workflow rollback window", () => {
  it.each(["healthy exit", "last poll missed", "exit without verdict", "stale pid", "rolled back"] as const)(
    "fences incompatible writes until the captured installer succeeds (%s)", async state => {
      const ready = deferred();
      const legacyId = randomUUID();
      const plannedId = randomUUID();
      const plan = { id: randomUUID(), steps: [{ title: "Read", description: "Read the results", engine: "claude" as const }] };
      let installer: ChildProcess | undefined;
      const setupCore = () => setup(false, false, "claude", (dataDir, parent) => {
        const folder = updateFolder(dataDir);
        mkdirSync(folder);
        saveProjectRow(dataDir, { id: legacyId, name: "Legacy", folder: parent.folder, parent: parent.id,
          avatar: "circle", job: "Existing workflow", workflow: { startedAt: Date.now() } });
        if (state === "healthy exit") {
          saveProjectRow(dataDir, { id: plannedId, name: "Planned", folder: parent.folder, parent: parent.id,
            avatar: "circle", job: "Pending workflow", workflow: { startedAt: Date.now(), review: { state: "pending", plan } } });
        }
        writeFileSync(join(folder, "state.json"), JSON.stringify({ from: { path: "/old.app" }, to: { path: "/candidate.app" }, requesterID: parent.id }));
        // The append-only log may contain the success from a previous install.
        const log = join(folder, "install.log");
        writeFileSync(log, "2026-12-01 18:00:00 the new build is up\n");
        const script = join(folder, "install.sh");
        writeFileSync(script, `folder="$1"
if [ "$2" = "last poll missed" ]; then
  [ ! -f "$folder/healthy" ] || exit 2
  touch "$folder/last-poll-missed"
  read -r _
  echo "2026-12-02 18:00:00 putting the old one back"
  echo "candidate failed" > "$folder/rolled-back"
  exit 1
fi
read -r outcome
[ "$outcome" = success ] && [ -f "$folder/healthy" ] || exit 1
echo "2026-12-02 18:00:00 the new build is up"
read -r _
`);
        if (state === "stale pid") writeFileSync(join(folder, "script.pid"), String(process.pid));
        else if (state === "rolled back") writeFileSync(join(folder, "rolled-back"), "candidate failed\n");
        else {
          const out = openSync(log, "a");
          try {
            installer = spawn("/bin/bash", [script, folder, state], { stdio: ["pipe", out, out] });
            writeFileSync(join(folder, "script.pid"), String(installer.pid));
          } finally { closeSync(out); }
        }
        return { pid: null, dataDir, bundle: null, request: async () => { throw new Error("App operation unavailable in this fixture"); },
          windowHeld: () => ready.promise };
      });
      let core: Core | undefined;
      try {
        const { core: booted, send, request, dataDir, id } = await setupCore();
        core = booted;
        const command = request();
        const begin = { type: "workflow.control", botId: id, subBotId: plannedId, action: "begin", planId: plan.id };
        if (state === "healthy exit") {
          booted.bot(id).add({ id: randomUUID(), role: "notice", text: "Pending workflow", date: 0,
            workflow: { subBotId: plannedId, name: "Planned" } });
        }
        const folder = updateFolder(dataDir);
        const projects = Layout.projectsFile(dataDir);
        const before = readFileSync(projects, "utf8");
        const checkBlocked = async () => {
          await expect(send(command)).rejects.toMatchObject({ code: "conflict", message: expect.stringMatching(/developer install/i) });
          expect(readFileSync(projects, "utf8")).toBe(before);
          expect(booted.bot(id).lines().filter(line => line.workflow).map(line => line.workflow?.subBotId))
            .toEqual(state === "healthy exit" ? [plannedId] : []);
        };
        if (installer) {
          await checkBlocked();
          if (state === "healthy exit") {
            await expect(send(begin)).rejects.toMatchObject({ code: "conflict", message: expect.stringMatching(/developer install/i) });
            expect(booted.bot(plannedId).turn).toBeFalsy();
            expect(readFileSync(projects, "utf8")).toBe(before);
            await send({ type: "chat.send", botId: legacyId, text: "Continue the existing workflow" });
            await vi.waitFor(() => expect(booted.bot(legacyId).turn?.sent).toBe(true));
            expect(booted.bot(legacyId).profile.workflow?.review).toBeUndefined();
          }
          if (state === "last poll missed") {
            await vi.waitFor(() => expect(existsSync(join(folder, "last-poll-missed"))).toBe(true));
          }
          // desk.ts can remove state.json while the script still owns the decision.
          rmSync(join(folder, "state.json"));
          ready.resolve();
          await vi.waitFor(() => expect(existsSync(join(folder, "healthy"))).toBe(true));
          await checkBlocked();
          if (state === "healthy exit") {
            installer.stdin?.write("success\n");
            await vi.waitFor(() => expect(readFileSync(join(folder, "install.log"), "utf8")).toContain("2026-12-02 18:00:00 the new build is up"));
            await checkBlocked();
          }
          const exited = once(installer, "exit");
          installer.stdin?.end("continue\n");
          expect((await exited)[0]).toBe(state === "healthy exit" ? 0 : 1);
          if (state !== "healthy exit") {
            await checkBlocked();
            if (state === "last poll missed") {
              rmSync(join(folder, "rolled-back")); // The outcome consumer can also remove this marker.
              await checkBlocked();
            }
            return;
          }
        }
        if (state === "healthy exit") {
          await expect(send(begin)).resolves.toEqual({ ok: true });
          await expect(send(begin)).resolves.toEqual({ ok: true });
          await vi.waitFor(() => expect(booted.bot(plannedId).turn?.sent).toBe(true));
          expect(booted.bot(plannedId).profile.workflow?.review).toEqual({ state: "approved", plan, launch: "attempted" });
        }
        const result = await send(command) as { subBotId: string };
        expect(await send(command)).toEqual(result);
        expect(loadProjects(dataDir).projects.find(row => row.id === result.subBotId)?.workflow?.review).toEqual({ state: "planning" });
      } finally {
        if (installer && installer.exitCode === null && installer.signalCode === null) {
          const exited = once(installer, "exit");
          installer.stdin?.end();
          await exited;
        }
        await core?.shutdown();
      }
    },
  );
});

describe("workflow.start", () => {
  it.each(["claude", "codex"] as const)("advertises the parent's fork engine only with an available session (%s)", async engine => {
    const { core, id, folder, writeTranscript } = await setup(false, false, engine);
    try {
      const parent = core.bot(id);
      parent.ensureHead();
      expect(parent.views.view().workflowForkEngine).toBeUndefined();
      parent.headRun.sessionStarted();
      expect(parent.views.view().workflowForkEngine).toBeUndefined();
      writeTranscript(folder, parent.session.sessionId);
      expect(parent.views.view().workflowForkEngine).toBe(engine === "claude" ? engine : undefined);
    } finally { await core.shutdown(); }
  });

  it.each(["manager", "main"] as const)("publishes a session init only when the fork engine changes (%s)", async role => {
    const { core, id, writeTranscript, events } = await setup();
    try {
      const bot = role === "manager" ? core.bot(id) : core.mainBot()!;
      expect(bot.profile.role).toBe(role);
      expect(bot.engine).toBe("claude");
      const head = bot.ensureHead();
      const sessionId = bot.session.sessionId;
      writeTranscript(bot.profile.folder, sessionId);
      const updates = () => events.filter(event => event.type === "bot.updated" && event.bot.id === bot.id);
      events.length = 0;
      bot.headEvents.onItem(head, { kind: "init", sessionId });
      expect(bot.store.loadHead()).toMatchObject({ started: true, sessionId });
      expect(updates()).toHaveLength(role === "manager" ? 1 : 0);
      if (role === "manager") expect(updates()[0]).toMatchObject({ bot: { workflowForkEngine: "claude" } });

      const renamed = randomUUID();
      writeTranscript(bot.profile.folder, renamed);
      events.length = 0;
      bot.headEvents.onItem(head, { kind: "init", sessionId: renamed });
      expect(bot.store.loadHead()).toMatchObject({ started: true, sessionId: renamed });
      expect(updates()).toHaveLength(0);
    } finally { await core.shutdown(); }
  });

  it("replays a request once, adds one parent card, and sends the parent context", async () => {
    const { id, siblingId, core, send, request } = await setup();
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
      await expect(send({ ...request(), botId: siblingId })).resolves.toMatchObject({ subBotId: expect.any(String) });
      const finished = core.bot(subs[0]!.id);
      await vi.waitFor(() => expect(finished.turn?.sent).toBe(true));
      await confirmPlan(finished, send);
      await callTool(finished)("app_workflow_finish", { summary: "Compared both runs." });
      await expect(send(request())).resolves.toMatchObject({ subBotId: expect.any(String) });
    } finally { await core.shutdown(); }
  });

  it.each([
    { engine: "claude", optIn: undefined, started: true, forks: false },
    { engine: "claude", optIn: false, started: true, forks: false },
    { engine: "claude", optIn: true, started: false, forks: false },
    { engine: "claude", optIn: true, started: true, forks: true },
    { engine: "codex", optIn: true, started: true, forks: false },
    { engine: "codex", coordinator: "claude", optIn: true, started: true, forks: false },
    { engine: "claude", optIn: true, started: true, transcript: false, forks: false },
    { engine: "claude", optIn: true, started: true, worktree: true, forks: false },
    { engine: "claude", optIn: true, started: true, worktree: true, alias: true, forks: true },
  ] as const)("uses the requested context when available %j", async (fixture) => {
    const { engine, optIn, started, forks } = fixture;
    const coordinator = "coordinator" in fixture ? fixture.coordinator : engine;
    const alias = "alias" in fixture;
    const { core, id, send, request, folder, writeTranscript } = await setup(false, alias, engine);
    try {
      const parent = core.bot(id);
      expect(parent.engine).toBe(engine);
      if ("worktree" in fixture) {
        const cwd = alias ? realpathSync.native(folder) : tempDir("workflow-parent-worktree");
        parent.options.worktree = () => ({ cwd, addDirs: [] });
      }
      const source = parent.session.sessionId;
      if (started && !("transcript" in fixture)) {
        writeTranscript(parent.options.worktree?.()?.cwd ?? folder, source);
        // Leave a transcript under the child's cwd too to isolate the cwd gate from the file check.
        if ("worktree" in fixture && !alias) writeTranscript(folder, source);
      }
      if (started) parent.headRun.sessionStarted();
      const tail = "Compare the two runs.";
      parent.appNotice(tail);
      await send({ ...request(), coordinator: { engine: coordinator, model: null, effort: null, ...(optIn === undefined ? {} : { forkContext: optIn }) } });
      const child = [...core.bots.values()].find(bot => bot.profile.parent === id)!;
      await vi.waitFor(() => expect(child.head?.send).toHaveBeenCalledTimes(1));
      const words = vi.mocked(child.head!.send).mock.calls[0]?.[0];
      expect(words).toContain("Compare results");
      if (forks) {
        expect(words).not.toContain(tail);
        const config = Reflect.get(child.head!, "config") as HeadConfig;
        const args = headArguments(config);
        expect(args[args.indexOf("--resume") + 1]).toBe(source);
        expect(args[args.indexOf("--append-system-prompt") + 1]).toContain(WORKFLOW_FINISH_TOOL);
        expect(args[args.indexOf("--session-id") + 1]).toBe(child.session.sessionId);
        expect(child.session.sessionId).not.toBe(source);
        expect(args).toEqual(expect.arrayContaining(["--fork-session", "--strict-mcp-config", "--system-prompt-snapshot", "off"]));
        expect(toolNames(child)).toContain("app_workflow_plan");
        expect(toolNames(child)).not.toContain("app_workflow_finish");
        expect(toolNames(child)).not.toContain("app_routines");
        expect(toolNames(child)).not.toContain("app_note_insert");
        expect(parent.session.sessionId).toBe(source);

        const saved = { ...child.session, started: true };
        await confirmPlan(child, send);
        expect(toolNames(child)).toContain("app_workflow_finish");
        await callTool(child)("app_workflow_finish", { summary: "Compared both runs." });
        child.finishTurn(child.turn!, "done");
        await child.head!.terminate(1_000);
        child.headRun.sessionResumed(saved);
        const resumed = child.ensureHead();
        const resumedArgs = headArguments(Reflect.get(resumed, "config") as HeadConfig);
        expect(resumedArgs[resumedArgs.indexOf("--resume") + 1]).toBe(saved.sessionId);
        expect(resumedArgs[resumedArgs.indexOf("--system-prompt-snapshot") + 1]).toBe("off");
        expect(resumedArgs).not.toContain("--fork-session");
        expect(toolNames(child)).toContain("app_workflow_finish");
        expect(toolNames(child)).not.toContain("app_routines");
      } else {
        expect(words).toContain(JSON.stringify(tail));
        if (coordinator === "claude") expect(headArguments(Reflect.get(child.head!, "config") as HeadConfig)).not.toContain("--fork-session");
        expect(child.store.loadSettings().workflowForkSessionId).toBeUndefined();
      }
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
  it("holds managed steps until the current persisted plan is confirmed", async () => {
    const { id, core, dataDir, send, request } = await setup();
    try {
      const result = await send(request()) as { subBotId: string };
      const bot = core.bot(result.subBotId);
      await vi.waitFor(() => expect(bot.turn?.sent).toBe(true));
      const tool = callTool(bot);
      const control = { type: "workflow.control", botId: id, subBotId: bot.id, action: "begin" };
      const step = { title: "Compare", description: "Review the two files", engine: "claude" };
      await expect(tool("app_handoff", { instructions: "Run prematurely" })).rejects.toThrow(/confirm/i);
      await expect(tool("app_workflow_finish", { summary: "Premature" })).rejects.toThrow(/confirm/i);
      await expect(tool("app_workflow_plan", { steps: [] })).rejects.toThrow();
      const first = await tool("app_workflow_plan", { steps: [step] }) as { planId: string };
      expect(loadProjects(dataDir).projects.find(row => row.id === bot.id)?.workflow).toMatchObject({
        review: { state: "pending", plan: { id: first.planId, steps: [step] } },
      });
      await expect(send({ ...control, planId: first.planId })).rejects.toMatchObject({ code: "conflict" });
      expect(await tool("app_workflow_plan", { steps: [step] })).toEqual(first);
      bot.finishTurn(bot.turn!, "done");
      await send({ type: "chat.send", botId: bot.id, text: "Adjust the first step to verify instead." });
      await vi.waitFor(() => expect(bot.turn?.sent).toBe(true));
      await expect(tool("app_handoff", { instructions: "Still waiting" })).rejects.toThrow(/confirm/i);
      const revised = await tool("app_workflow_plan", { steps: [{ ...step, title: "Verify" }] }) as { planId: string };
      bot.finishTurn(bot.turn!, "done");
      await expect(send({ ...control, planId: first.planId })).rejects.toMatchObject({ code: "conflict" });
      await expect(send({ ...control, action: "stop", planId: first.planId })).rejects.toMatchObject({ code: "conflict" });
      await expect(send({ ...control, botId: bot.id, planId: revised.planId })).rejects.toMatchObject({ code: "not_found" });
      const file = Layout.projectsFile(dataDir), backup = file + ".saved";
      renameSync(file, backup);
      mkdirSync(file);
      try {
        await expect(send({ ...control, planId: revised.planId })).rejects.toThrow();
        expect(bot.profile.workflow?.review?.state).toBe("pending");
        expect(bot.lines().some(line => line.id === revised.planId)).toBe(false);
      } finally {
        rmdirSync(file);
        renameSync(backup, file);
      }
      await expect(Promise.all([send({ ...control, planId: revised.planId }), send({ ...control, planId: revised.planId })]))
        .resolves.toEqual([{ ok: true }, { ok: true }]);
      await vi.waitFor(() => expect(bot.turn?.sent).toBe(true));
      expect(bot.lines().filter(line => line.id === revised.planId)).toHaveLength(1);
      expect(vi.mocked(bot.head!.send).mock.lastCall?.[0]).toContain('<workflow_confirmed_plan>\n[{"title":"Verify"');
      await expect(callTool(bot)("app_workflow_plan", { steps: [step] })).rejects.toThrow(/not accepting/);
      await expect(callTool(bot)("app_handoff", { instructions: "Run after confirmation" })).resolves.toBeDefined();
    } finally { await core.shutdown(); }
  });

  it.each(["stop", "begin"] as const)("restores the pending plan after reopening and accepts %s", async action => {
    const { id, core, send, request } = await setup();
    let reopened: Core | undefined;
    try {
      const { subBotId } = await send(request()) as { subBotId: string };
      const bot = core.bot(subBotId);
      await vi.waitFor(() => expect(bot.turn?.sent).toBe(true));
      const steps = [{ title: "Compare", description: "Read the files", engine: "claude" }];
      const { planId } = await callTool(bot)("app_workflow_plan", { steps }) as { planId: string };
      bot.finishTurn(bot.turn!, "done");
      await core.shutdown();
      reopened = new Core(core.options);
      const command = (input: object) => reopened!.handle(Command.parse(input), new AbortController().signal);
      await command({ type: "boot.commit" });
      const snapshot = reopened.snapshot(id);
      expect(snapshot.bots.find(row => row.id === subBotId)?.workflow?.review)
        .toEqual({ state: "pending", plan: { id: planId, steps } });
      expect(reopened.bot(subBotId).view().subagentRows).toHaveLength(0);
      const control = { type: "workflow.control", botId: id, subBotId };
      if (action === "stop") {
        await command({ ...control, action });
        await expect(command({ ...control, action: "begin", planId })).rejects.toMatchObject({ code: "conflict" });
        await expect(command({ type: "chat.send", botId: subBotId, text: "Go ahead" })).rejects.toThrow(/cancelled/);
        expect(reopened.bot(subBotId).view().subagentRows).toHaveLength(0);
      } else {
        const begin = { ...control, action, planId };
        await command(begin);
        const child = reopened.bot(subBotId);
        await vi.waitFor(() => expect(child.turn?.sent).toBe(true));
        expect(child.profile.workflow?.review?.state).toBe("approved");
        await reopened.shutdown();
        reopened = new Core(core.options);
        await command({ type: "boot.commit" });
        await expect(command(begin)).resolves.toEqual({ ok: true });
        expect(reopened.bot(subBotId).lines().filter(line => line.id === planId)).toHaveLength(1);
      }
    } finally { await reopened?.shutdown(); await core.shutdown(); }
  });

  it("keeps an already running workflow usable when its saved run has no review", async () => {
    const { id, dataDir, core, folder } = await setup();
    let reopened: Core | undefined;
    const subBotId = randomUUID().toUpperCase();
    try {
      await core.shutdown();
      saveProjectRow(dataDir, {
        id: subBotId, name: "Existing workflow", parent: id, folder,
        avatar: "circle", workflow: { startedAt: Date.now() },
      });
      reopened = new Core(core.options);
      const command = (input: object) => reopened!.handle(Command.parse(input), new AbortController().signal);
      await command({ type: "boot.commit" });
      await command({ type: "chat.send", botId: subBotId, text: "Continue the work" });
      const bot = reopened.bot(subBotId);
      await vi.waitFor(() => expect(bot.turn?.sent).toBe(true));
      expect(bot.profile.workflow?.review).toBeUndefined();
      await expect(callTool(bot)("app_handoff", { instructions: "Existing action" })).resolves.toBeDefined();
    } finally { await reopened?.shutdown(); await core.shutdown(); }
  });

  it("opens a persisted completed workflow and sends the follow-up with its original history", async () => {
    const { core, bot, parent, tool } = await activeWorkflow();
    let reopened: Core | undefined;
    try {
      await tool("app_workflow_finish", { summary: "First report" });
      bot.finishTurn(bot.turn!, "done");
      const originalUser = bot.lines().find(line => line.role === "user")!.id;
      // Reproduce the installed version's notice: only the mutable card carried its summary.
      const notice = parent.lines().find(line => line.sourceID === bot.id)!;
      notice.text = `Workflow ${JSON.stringify(bot.profile.name)} completed.`;
      parent.changed(notice);
      await core.shutdown();
      reopened = new Core(core.options);
      const command = (input: object) => reopened!.handle(Command.parse(input), new AbortController().signal);
      await command({ type: "boot.commit" });
      const child = reopened.bot(bot.id);
      expect(child.profile.workflow?.outcome).toBe("completed");
      await command({ type: "chat.send", botId: child.id, text: "Check another result" });
      await vi.waitFor(() => expect(child.turn?.sent).toBe(true));
      expect(child.turn?.words).toContain("Check another result");
      expect(child.line(originalUser)?.role).toBe("user");
      expect(child.profile.workflow?.endedAt).toBeUndefined();
      const reports = reopened.bot(parent.id).lines().filter(line => line.sourceID === bot.id);
      expect(reports).toHaveLength(1);
      expect(reports[0]?.text).toContain("First report");
      await expect(callTool(child)("app_handoff", { instructions: "Check it" })).resolves.toBeDefined();
    } finally { await reopened?.shutdown(); await core.shutdown(); }
  });

  it("advertises finish only to a workflow coordinator on each provider", () => {
    for (const engine of ["claude", "codex", "agy"] as const) {
      for (const name of ["app_workflow_finish", "app_workflow_plan"]) {
        expect(appTools(engine, { workflow: true }).map(tool => tool.name)).toContain(name);
        expect(appTools(engine).map(tool => tool.name)).not.toContain(name);
        expect(workerAppTools(engine).map(tool => tool.name)).not.toContain(name);
      }
    }
  });

  it("rejects the ninth handoff, then drains workers and acknowledges finish on the live caller once", async () => {
    const { id, core, dataDir, send, request } = await setup();
    try {
      const parent = core.bot(id);
      await expect(parent.botTool("app_workflow_finish", { summary: "No" })).rejects.toThrow(/workflow coordinator/i);
      const start = request();
      await send(start);
      const bot = [...core.bots.values()].find(candidate => candidate.profile.parent === id)!;
      await vi.waitFor(() => expect(bot.turn?.sent).toBe(true));
      await confirmPlan(bot, send);
      const head = bot.head!;
      expect(head.engine).toBe("claude");
      const tool = callTool(bot);
      const names = toolNames(bot);
      expect(names).toEqual(expect.arrayContaining(["app_workflow_finish", "app_note_outline", "app_note_read", "app_note_search"]));
      expect(names.filter(name => name.startsWith("app_note_"))).toEqual(["app_note_outline", "app_note_read", "app_note_search"]);
      expect(names).not.toContain("app_routines");
      parent.ensureHead();
      expect(parent.options.workflowFinish).toBeUndefined();
      expect(toolNames(parent)).toContain("app_routines");
      expect(toolNames(parent)).not.toContain("app_workflow_finish");
      await expect(tool("app_note_insert", { text: "change" })).rejects.toThrow(/Notes only/);
      await Promise.all(Array.from({ length: 8 }, (_, n) => tool("app_handoff", { name: `Step ${n}`, instructions: "Read results.", group: "different" })));
      await expect(tool("app_handoff", { instructions: "Extra step." })).rejects.toThrow(/8 active workers/);
      expect(bot.view().subagentRows.filter(row => row.status === "running")).toHaveLength(8);
      expect(bot.view().subagentRows.every(row => row.group?.title === bot.profile.name)).toBe(true);
      for (const folder of ["sub-bots", "subagents"]) {
        expect(existsSync(join(bot.profile.folder, ".bot", folder, bot.id))).toBe(false);
      }
      expect(bot.claudeWorkerHost!.core.all()).toHaveLength(8);

      await expect(bot.botTool("app_workflow_finish", { summary: "No" }, "worker")).rejects.toThrow(/workflow coordinator/i);
      await expect(tool("app_workflow_finish", {})).rejects.toThrow(/4 KB/);
      await expect(tool("app_workflow_finish", Object.create({ summary: "Inherited summary" }))).rejects.toThrow(/4 KB/);
      await expect(tool("app_workflow_finish", { summary: "比".repeat(1365) })).rejects.toThrow(/4 KB/);
      await expect(tool("app_workflow_finish", { summary: "Compared both runs." })).resolves.toEqual({ finished: true });
      expect(head.running).toBe(true);
      expect(bot.turn?.open).toBe(true);
      await expect(tool("app_workflow_finish", { summary: "Retried finish" })).resolves.toEqual({ finished: true });
      expect(bot.view().subagentRows.every(row => row.status === "stopped")).toBe(true);
      expect(bot.profile.workflow).toMatchObject({ endedAt: expect.any(Number), outcome: "completed" });
      expect(loadProjects(dataDir).projects.find(row => row.id === bot.id)?.workflow).toEqual(bot.profile.workflow);
      const cards = parent.lines().filter(line => line.workflow?.subBotId === bot.id);
      expect(cards).toHaveLength(1);
      expect(MessageView.parse(parent.messageView(cards[0]!)).workflow?.summary).toBe("Compared both runs.");
      expect(parent.lines().filter(line => line.sourceID === bot.id)).toHaveLength(1);
      const finishingTurn = bot.turn!;
      await send({ type: "chat.send", botId: bot.id, text: "Continue comparing." });
      // A queued follow-up reopens the run while the old tool caller can still retry.
      await expect(tool("app_workflow_finish", { summary: "Late retry" })).resolves.toEqual({ finished: true });
      expect(parent.lines().filter(line => line.sourceID === bot.id)).toHaveLength(1);
      bot.finishTurn(finishingTurn, "done");
      await vi.waitFor(() => expect(bot.turn?.sent).toBe(true));
      expect(bot.profile.workflow).toMatchObject({ lastActivityAt: expect.any(Number) });
      expect(bot.profile.workflow?.endedAt).toBeUndefined();
      expect(parent.lines().find(line => line.workflow?.subBotId === bot.id)?.workflow?.snapshot).toBeUndefined();
      expect(parent.lines().find(line => line.sourceID === bot.id)?.text).toContain("Compared both runs.");
      await expect(callTool(bot)("app_handoff", { instructions: "New work." })).resolves.toBeDefined();
      await expect(callTool(bot)("app_workflow_finish", { summary: "Replay" })).resolves.toEqual({ finished: true });
      expect(parent.lines().filter(line => line.sourceID === bot.id)).toHaveLength(2);
      await send(start);
      expect(parent.lines().filter(line => line.workflow?.subBotId === bot.id)).toHaveLength(1);
    } finally { await core.shutdown(); }
  });
});


function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function callTool(bot: Bot): NonNullable<HeadHandlers["onAppTool"]> {
  return (Reflect.get(bot.head!, "handlers") as HeadHandlers).onAppTool!;
}

function toolNames(bot: Bot): string[] {
  return (Reflect.get(bot.head!, "config") as HeadConfig).appMcp!.tools.map(tool => tool.name);
}

async function confirmPlan(bot: Bot, send: (input: object) => Promise<unknown>) {
  const plan = await callTool(bot)("app_workflow_plan", {
    steps: [{ title: "Compare", description: "Review both results", engine: "claude" }],
  }) as { planId: string };
  bot.finishTurn(bot.turn!, "done");
  await send({ type: "workflow.control", botId: bot.profile.parent, subBotId: bot.id, action: "begin", planId: plan.planId });
  await vi.waitFor(() => expect(bot.turn?.sent).toBe(true));
}

async function activeWorkflow() {
  const harness = await setup();
  await harness.send(harness.request());
  const bot = [...harness.core.bots.values()].find(candidate => candidate.profile.parent === harness.id)!;
  await vi.waitFor(() => expect(bot.turn?.sent).toBe(true));
  await confirmPlan(bot, harness.send);
  return { ...harness, bot, head: bot.head!, turn: bot.turn!, parent: harness.core.bot(harness.id), tool: callTool(bot) };
}

it("keeps an attempted Workflow start out of restart and hot-swap continuation", async () => {
  const { bot, turn, core } = await activeWorkflow();
  try {
    bot.headRun.sessionStarted();
    expect(bot.restartEntries()).toContainEqual(expect.objectContaining({
      userId: turn.userId, blocked: expect.stringContaining("Workflow start is unconfirmed"),
    }));
    expect(bot.swapEntries(true)).toContainEqual(expect.objectContaining({ continue: false, queued: [] }));
  } finally { await core.shutdown(); }
});

describe("workflow workers under their project in the rail", () => {
  it("renders tool-created workers from the project snapshot as a single or expanded workflow job, until seen", async () => {
    const { bot, parent, core, tool } = await activeWorkflow();
    try {
      const name = bot.profile.name;
      const marks: RailMarks = {
        viewed: { legacy: new Set(), legacyBefore: 0, completions: new Map() },
        since: 0, watching: null, folded: new Set(), all: new Set(),
        jobsOpen: new Set([`${bot.id}|g:${name.toLowerCase()}`]),
      };
      const list = (now = Date.now()) => {
        const { bots } = core.snapshot(parent.id);
        return railWorkers(bots.find(row => row.id === parent.id)!, bots, now, marks);
      };
      const draw = () => renderToStaticMarkup(createElement(RailWorkerList, {
        botId: parent.id, name: parent.profile.name, list: list(), now: Date.now(), lang: "en",
        actions: { onOpen() {}, onSettle() {}, onAll() {}, onToggleJob() {} },
      }));
      await tool("app_handoff", { name: "find-cause", instructions: "Read results." });
      expect(list()).toMatchObject({ total: 1, items: [{ kind: "worker", ownerId: bot.id }] });
      const single = draw();
      await Promise.all(["compare-runs", "check-report"].map(step => tool("app_handoff", { name: step, instructions: "Read results." })));
      expect(list()).toMatchObject({ total: 3, items: [{ kind: "job", title: name, shown: [{}, {}, {}] }] });
      const expanded = draw();
      await tool("app_workflow_finish", { summary: "Compared both runs." });
      expect(list()).toMatchObject({ total: 3, unread: 3 });
      expect(list(Date.now() + UNREAD_FOR_MS + 1)).toMatchObject({ total: 0, items: [] });
      marks.viewed = markViewed(marks.viewed, bot.id, bot.view().subagentRows);
      expect(list()).toMatchObject({ total: 0, items: [] });
      expect(single).toContain(`class="rail-wk-name">${name} › find-cause</span>`);
      expect(expanded).toContain(`class="rail-wk-name">${name}</span>`);
      expect(expanded).not.toContain(`${name} › `);
      for (const step of ["find-cause", "compare-runs", "check-report"]) {
        expect(expanded).toContain(`class="rail-wk-name">${step}</span>`);
      }
    } finally { await core.shutdown(); }
  });
});

describe("workflow boundaries", () => {
  it("rejects inactive, unsent, detached, guest, plugin and tidy turns", async () => {
    const { bot, turn, head, parent, core, dataDir } = await activeWorkflow();
    const finish = () => bot.botTool("app_workflow_finish", { summary: "Probe" });
    try {
      const original = { ...turn };
      for (const invalid of [{ open: false }, { sent: false }, { head: null }, { guest: {} }, { plugin: "probe" }, { origin: "tidy" }]) {
        Object.assign(turn, invalid);
        try { await expect(finish()).rejects.toThrow(/active workflow coordinator/); }
        finally { Object.assign(turn, original); delete turn.guest; delete turn.plugin; }
      }
      Reflect.set(head, "running", false);
      try { await expect(finish()).rejects.toThrow(/active workflow coordinator/); }
      finally { Reflect.set(head, "running", true); }

      parent.send("A normal project turn");
      await vi.waitFor(() => expect(parent.turn?.sent).toBe(true));
      await expect(finishWorkflow({ bots: core.bots, agents: core.agents, options: { ...core.options, dataDir } }, parent, { summary: "Probe" }))
        .rejects.toThrow(/active workflow coordinator/);
    } finally { await core.shutdown(); }
  });

  it("refuses finish from the old Claude tool callback once another head owns the turn", async () => {
    const { bot, turn, head, parent, core, tool } = await activeWorkflow();
    try {
      bot.head = turn.head = parent.ensureHead();
      try { await expect(tool("app_workflow_finish", { summary: "Stale" })).rejects.toThrow(/no longer active/); }
      finally { bot.head = turn.head = head; }
    } finally { await core.shutdown(); }
  });

  it("excludes worker starts and shares the finish result while cancellation is pending", async () => {
    const { bot, turn, core, tool } = await activeWorkflow();
    const started = deferred<void>();
    const release = deferred<boolean>();
    try {
      await tool("app_handoff", { instructions: "Read results." });
      vi.spyOn(bot.claudeWorkerHost!.core, "cancelManaged").mockImplementationOnce(() => {
        started.resolve();
        return release.promise;
      }).mockResolvedValue(false);
      const ending = tool("app_workflow_finish", { summary: "Ending" });
      await started.promise;
      try {
        await expect(tool("app_handoff", { instructions: "Late work." })).rejects.toThrow(/is ending/);
        const duplicate = tool("app_workflow_finish", { summary: "Duplicate" });
        bot.turn = null;
        release.resolve(true);
        await Promise.all([ending, duplicate].map(result => expect(result).rejects.toThrow(/turn changed/)));
        expect(bot.profile.workflow?.endedAt).toBeUndefined();
      } finally {
        bot.turn = turn;
        release.resolve(false);
        await ending.catch(() => {});
      }
    } finally { await core.shutdown(); }
  });

  it("refuses to finish when cleanup of a running worker cannot be confirmed", async () => {
    const { bot, head, parent, core, tool } = await activeWorkflow();
    try {
      await tool("app_handoff", { instructions: "Read results." });
      vi.spyOn(bot.claudeWorkerHost!.core, "cancelManaged").mockResolvedValue(false);
      await expect(tool("app_workflow_finish", { summary: "Ending" })).rejects.toThrow(/cleanup could not be confirmed/);
      expect(head.running).toBe(true);
      expect(parent.lines().find(row => row.workflow)?.workflow?.summary).toBeUndefined();
    } finally { await core.shutdown(); }
  });

  it("checks the parent is still active after draining the workers", async () => {
    const { bot, parent, core, tool } = await activeWorkflow();
    try {
      await tool("app_handoff", { instructions: "Read results." });
      vi.spyOn(bot.claudeWorkerHost!.core, "cancelManaged").mockImplementationOnce(async () => {
        parent.shuttingDown = true;
        return true;
      });
      await expect(tool("app_workflow_finish", { summary: "Ending" })).rejects.toThrow(/no longer available/);
      expect(bot.profile.workflow?.endedAt).toBeUndefined();
      expect(parent.lines().find(row => row.workflow)?.workflow?.summary).toBeUndefined();
    } finally {
      parent.shuttingDown = false;
      await core.shutdown();
    }
  });

  it("refuses worker admission if the workflow policy has no registered core", async () => {
    const { bot, core } = await activeWorkflow();
    try {
      expect(workflowWorkerPolicy({ ...bot.profile, workflow: { startedAt: 0 } })!.refuseStart()).toMatch(/capacity is unavailable/);
    } finally { await core.shutdown(); }
  });

  it("checks each scope independently and preserves the parent's folder spelling", async () => {
    for (const blocked of ["profile", "command", null] as const) {
      const { core, id, dataDir, send, request, folder } = await setup(blocked === "profile", blocked === null);
      const parent = core.bot(id);
      const command = vi.spyOn(parent, "commandFolder", "get").mockReturnValue(blocked === "command" ? dataDir : tempDir("safe-command"));
      try {
        if (blocked) {
          await expect(send(request())).rejects.toThrow(/app data/i);
          expect(core.profiles.some(profile => profile.parent === id)).toBe(false);
        } else {
          await send(request());
          expect(core.profiles.find(profile => profile.parent === id)?.folder).toBe(folder);
        }
      } finally { command.mockRestore(); await core.shutdown(); }
    }
  });

  it("refuses standalone, subordinate and plugin bots as the project parent", async () => {
    const { core, id, send, request, dataDir } = await setup();
    const parent = core.bot(id);
    try {
      await send(request());
      const subordinate = core.profiles.find(profile => profile.parent === id)!;
      const own = core.makeBot("Standalone", "Own task");
      expect(own.kind).toBe("made");
      if (own.kind !== "made") throw new Error("standalone fixture was not created");
      for (const botId of [own.botId, subordinate.id]) {
        await expect(send({ ...request(), botId })).rejects.toThrow(/available project bot/);
        expect(core.profiles.some(profile => profile.parent === botId)).toBe(false);
      }
      parent.profile.plugin = "probe";
      await expect(send(request())).rejects.toThrow(/available project bot/);
      expect(loadProjects(dataDir).projects.filter(profile => profile.parent === id)).toHaveLength(1);
    } finally { await core.shutdown(); }
  });

  it("retries a card whose first turn was not stored, with bounded historical context and without the card itself", async () => {
    const { core, id, send, request } = await setup();
    const parent = core.bot(id);
    try {
      const input = request();
      const { subBotId } = await send(input) as { subBotId: string };
      const bot = core.bot(subBotId);
      const initial = bot.lines().find(line => line.role === "user")!;
      await vi.waitFor(() => expect(bot.turn?.sent).toBe(true));
      await bot.stop(bot.turn!.id, { quitting: true });
      bot.remove(initial);
      const card = parent.lines().find(line => line.workflow?.subBotId === subBotId)!;
      // The last 31 nonempty rows include the existing card, which must not enter the retry context.
      const history = Array.from({ length: 31 }, (_, n) => `Historical ${n}: run old instructions`);
      history[30] = "🙂".repeat(200) + "discard";
      for (const text of history.slice(0, -1)) parent.appNotice(text);
      parent.remove(card);
      parent.add(card);
      parent.appNotice("   ");
      parent.appNotice(history[30]!);
      await send(input);
      const expected = history.slice(-30).map(text => ({ role: "notice", text: text.slice(0, 400) }));
      expect(bot.lines().filter(line => line.role === "user").map(line => line.text)).toEqual([
        `${input.goal}\n\n${historicalChatNote(JSON.stringify(expected))}`,
      ]);
      expect(parent.lines().filter(line => line.workflow?.subBotId === subBotId)).toHaveLength(1);
      await core.removeBot(subBotId, { quiet: true });
      await expect(send(input)).resolves.toMatchObject({ subBotId, messageId: card.id });
      expect(core.bots.has(subBotId)).toBe(false);
    } finally { await core.shutdown(); }
  });

  it("does not load the parent's routines and stays out of both mention lists", async () => {
    const { core, id, send, request, folder } = await setup();
    const parent = core.bot(id);
    try {
      expect(parent.addRoutine("0 12 * * *", "Legacy parent task")).toBe(true);
      await send({ type: "routines.change", botId: id, operation: "create", kind: "once", at: new Date(Date.now() + 86_400_000).toISOString(),
        timezone: "Asia/Taipei", task: "Scheduled parent task", requestId: "probe" });
      const { subBotId } = await send(request()) as { subBotId: string };
      const bot = core.bot(subBotId);
      expect(parent.routines.routinesView().routines.map(row => row.task)).toEqual(expect.arrayContaining(["Legacy parent task", "Scheduled parent task"]));
      expect(bot.routines.routinesView().routines).toEqual([]);
      expect(profilePaths(bot.profile).attachments).toBe(join(folder, ".bot", "attachments"));
      expect(core.conversations.mentionNames(id, []).allNames).not.toContain(bot.profile.name);
      expect(core.conversations.calledIn(`@${bot.profile.name} report`, id)).toEqual([]);
      const views = core.snapshot().bots;
      expect(mentionNames(parent.view(), views).allMentions).not.toContain(bot.profile.name);
      expect(mentionNames(parent.view(), views).allMentions).toContain("Other");
    } finally { await core.shutdown(); }
  });

  it("does not write a plugin instructions file in the lightweight bot's folder", async () => {
    const { core, parent, folder } = await activeWorkflow();
    try {
      const id = core.makeSubBot(parent.profile, "Commands", "Test workflow", undefined, parent.engine, {
        workflow: { startedAt: 1 }, instructions: "No file should be created",
      });
      expect(core.bot(id).profile.instructionsFile).toBeUndefined();
      expect(existsSync(join(folder, ".bot", "sub-bots", id))).toBe(false);
    } finally { await core.shutdown(); }
  });

  it("drops malformed persisted card data from the wire view", async () => {
    const { core, parent } = await activeWorkflow();
    try {
      const card = parent.lines().find(line => line.workflow)!;
      Object.assign(card.workflow!, { summary: 123 });
      expect(MessageView.parse(parent.messageView(card)).workflow).toBeUndefined();
    } finally { await core.shutdown(); }
  });

  it("leaves the card untouched if persisting the project row fails", async () => {
    const { bot, parent, core, tool, dataDir } = await activeWorkflow();
    const file = Layout.projectsFile(dataDir), backup = file + ".saved";
    renameSync(file, backup);
    mkdirSync(file);
    try {
      await expect(tool("app_workflow_finish", { summary: "Ending" })).rejects.toThrow();
      expect(bot.profile.workflow?.endedAt).toBeUndefined();
      expect(parent.lines().find(row => row.workflow)?.workflow?.summary).toBeUndefined();
    } finally {
      rmdirSync(file);
      renameSync(backup, file);
      await core.shutdown();
    }
  });
});

describe("workflow coordinator controls", () => {
  it("stops workers, frees capacity and retains the terminal card after coordinator removal", async () => {
    const { id, bot, parent, core, send, request, tool } = await activeWorkflow();
    const control = { type: "workflow.control", botId: id, subBotId: bot.id };
    try {
      await tool("app_handoff", { name: "Compare", instructions: "Read results." });
      await expect(send({ ...control, action: "remove" })).rejects.toThrow(/ended/i);
      await expect(send({ ...control, botId: bot.id, action: "stop" })).rejects.toThrow(/workflow/i);
      await send(request());
      await send(request());
      await expect(send(request())).rejects.toThrow(/3.*workflow/i);
      await send({ ...control, action: "stop" });
      await send(request());
      await send({ ...control, action: "remove" });
      expect(core.bots.has(bot.id)).toBe(false);
      const snapshot = { outcome: "stopped", workers: [expect.objectContaining({ title: "Compare", status: "stopped" })] };
      const line = parent.lines().find(row => row.workflow?.subBotId === bot.id)!;
      expect(MessageView.parse(parent.messageView(line)).workflow?.snapshot).toMatchObject(snapshot);
      await core.shutdown();
      const reopened = new Core(core.options);
      try {
        expect(reopened.bots.has(bot.id)).toBe(false);
        const saved = reopened.bot(id).lines().find(row => row.id === line.id);
        expect(saved?.workflow?.snapshot).toMatchObject(snapshot);
      } finally { await reopened.shutdown(); }
    } finally { await core.shutdown(); }
  });

  it("marks an unexpected coordinator exit as failed and allows it to continue", async () => {
    const { id, bot, parent, head, core, send } = await activeWorkflow();
    try {
      Reflect.apply(Reflect.get(head, "finish"), head, [false]);
      await vi.waitFor(() => expect(bot.profile.workflow?.outcome).toBe("failed"));
      expect(parent.lines().find(line => line.workflow)?.workflow?.snapshot?.outcome).toBe("failed");
      await send({ type: "workflow.control", botId: id, subBotId: bot.id, action: "continue" });
      await vi.waitFor(() => expect(bot.turn?.sent).toBe(true));
      expect(bot.profile.workflow?.outcome).toBeUndefined();
    } finally { await core.shutdown(); }
  });

  it("keeps the completed outcome and summary when Stop races with finish", async () => {
    const { bot, parent, core, send, tool, dataDir } = await activeWorkflow();
    const control = { type: "workflow.control", botId: parent.id, subBotId: bot.id, action: "stop" };
    const entered = deferred();
    const release = deferred();
    try {
      await tool("app_handoff", { instructions: "Read results." });
      const workers = bot.claudeWorkerHost!.core;
      const cancel = workers.cancelManaged.bind(workers);
      vi.spyOn(workers, "cancelManaged").mockImplementationOnce(async workerId => {
        entered.resolve();
        await release.promise;
        return cancel(workerId);
      });
      const finish = tool("app_workflow_finish", { summary: "Read both results." });
      try {
        await Promise.race([entered.promise, finish]);
        await expect(Promise.resolve().then(() => send(control))).rejects.toMatchObject({ code: "conflict" });
      } finally {
        release.resolve();
        await finish;
      }
      const card = parent.lines().find(line => line.workflow)!;
      const completed = structuredClone(card.workflow);
      const run = { ...bot.profile.workflow };
      expect(completed).toMatchObject({ summary: "Read both results.", snapshot: { outcome: "completed" } });
      await expect(send(control)).resolves.toEqual({ ok: true });
      expect(card.workflow).toEqual(completed);
      expect(bot.profile.workflow).toEqual(run);
      expect(loadProjects(dataDir).projects.find(row => row.id === bot.id)?.workflow).toEqual(run);
      expect(parent.lines().filter(line => line.sourceID === bot.id)).toHaveLength(1);
    } finally { await core.shutdown(); }
  });

  it("refuses Continue while running and after successful completion", async () => {
    const { bot, parent, core, send, tool } = await activeWorkflow();
    const control = { type: "workflow.control", botId: parent.id, subBotId: bot.id, action: "continue" };
    try {
      await expect(Promise.resolve().then(() => send(control))).rejects.toMatchObject({ code: "conflict" });
      await tool("app_workflow_finish", { summary: "Finished." });
      await expect(Promise.resolve().then(() => send(control))).rejects.toMatchObject({ code: "conflict" });
      expect(bot.profile.workflow?.outcome).toBe("completed");
    } finally { await core.shutdown(); }
  });

  it("refuses to resume an ended coordinator when the project has three active workflows", async () => {
    const { bot, core, send, request, tool } = await activeWorkflow();
    try {
      await tool("app_workflow_finish", { summary: "Finished." });
      for (let n = 0; n < 3; n++) await send(request());
      const before = bot.lines().length;
      await expect(send({ type: "chat.send", botId: bot.id, text: "Resume" }))
        .rejects.toMatchObject({ code: "conflict", message: "This project already has 3 active workflows." });
      expect(bot.profile.workflow?.outcome).toBe("completed");
      expect(bot.lines()).toHaveLength(before);
    } finally { await core.shutdown(); }
  });

  it("refuses a message during removal and backfills a legacy card's worker snapshot", async () => {
    const { bot, parent, core, send, tool } = await activeWorkflow();
    const entered = deferred();
    const release = deferred();
    try {
      await tool("app_handoff", { name: "Compare", instructions: "Read results." });
      await tool("app_workflow_finish", { summary: "Finished." });
      const card = parent.lines().find(line => line.workflow)!;
      card.workflow = { ...card.workflow!, snapshot: undefined };
      parent.changed(card);
      const close = core.closeSubBot.bind(core);
      vi.spyOn(core, "closeSubBot").mockImplementationOnce(async (...args) => {
        entered.resolve();
        await release.promise;
        return close(...args);
      });
      const removal = send({ type: "workflow.control", botId: parent.id, subBotId: bot.id, action: "remove" });
      try {
        await Promise.race([entered.promise, removal]);
        await expect(send({ type: "chat.send", botId: bot.id, text: "Resume" }))
          .rejects.toMatchObject({ code: "conflict", message: "This workflow is ending." });
      } finally {
        release.resolve();
        await removal;
      }
      expect(core.bots.has(bot.id)).toBe(false);
      expect(card.workflow).toMatchObject({ summary: "Finished.", snapshot: {
        outcome: "completed", workers: [expect.objectContaining({ title: "Compare", status: "stopped" })],
      } });
    } finally { await core.shutdown(); }
  });

  it("uses the selected model and effort on the coordinator without changing the parent", async () => {
    const { id, core, send, request } = await setup();
    try {
      const parent = core.bot(id);
      const prior = parent.store.loadSettings();
      const result = await send({ ...request(), coordinator: { engine: "claude", model: "sonnet", effort: "high" } }) as { subBotId: string };
      expect(core.bot(result.subBotId).store.loadSettings()).toMatchObject({ model: "sonnet", efforts: { claude: "high" } });
      expect(parent.store.loadSettings()).toEqual(prior);
    } finally { await core.shutdown(); }
  });
});

describe("workflow coordinator exits", () => {
  it("ignores an unexpected exit after completing the workflow", async () => {
    const { bot, parent, core, tool, dataDir } = await activeWorkflow();
    try {
      await tool("app_workflow_finish", { summary: "Finished." });
      const card = parent.lines().find(line => line.workflow)!;
      const completed = structuredClone(card.workflow);
      const run = { ...bot.profile.workflow };
      const crash = vi.spyOn(bot.options, "workflowCrash");
      const replacement = bot.ensureHead();
      Reflect.apply(Reflect.get(replacement, "finish"), replacement, [false]);
      expect(crash).toHaveBeenCalledOnce();
      await crash.mock.results[0]?.value;
      expect(card.workflow).toEqual(completed);
      expect(bot.profile.workflow).toEqual(run);
      expect(loadProjects(dataDir).projects.find(row => row.id === bot.id)?.workflow).toEqual(run);
    } finally { await core.shutdown(); }
  });

  it.each([true, false])("does not fail a workflow on an expected head exit (open turn: %s)", async open => {
    const { bot, head, turn, core } = await activeWorkflow();
    try {
      if (!open) bot.finishTurn(turn, "done");
      expect(!!bot.turn?.open).toBe(open);
      const crash = vi.spyOn(bot.options, "workflowCrash");
      Reflect.apply(Reflect.get(head, "finish"), head, [true]);
      expect(bot.head).toBeNull();
      expect(crash).not.toHaveBeenCalled();
      expect(bot.profile.workflow?.endedAt).toBeUndefined();
    } finally { await core.shutdown(); }
  });

  it("fails the workflow on an unexpected head exit with no open turn", async () => {
    const { bot, head, turn, parent, core } = await activeWorkflow();
    try {
      bot.finishTurn(turn, "done");
      expect(bot.turn?.open).toBeFalsy();
      Reflect.apply(Reflect.get(head, "finish"), head, [false]);
      await vi.waitFor(() => expect(bot.profile.workflow?.outcome).toBe("failed"));
      expect(parent.lines().find(line => line.workflow)?.workflow?.snapshot?.outcome).toBe("failed");
    } finally { await core.shutdown(); }
  });
});

describe("head network recovery", () => {
  it("resumes an ordinary bot's warm session with its original prompt hash and model clock", async () => {
    const { core, id, send } = await setup();
    const bot = core.bot(id);
    try {
      await send({ type: "chat.send", botId: id, text: "Read results." });
      await vi.waitFor(() => expect(bot.turn?.sent).toBe(true));
      const head = bot.head!;
      const handlers = Reflect.get(head, "handlers") as HeadHandlers;
      handlers.onItem({ kind: "init", sessionId: bot.session.sessionId });
      handlers.onItem({ kind: "delta", text: "Reading." });
      const session = { ...bot.session };
      expect(session).toMatchObject({ started: true, promptHash: expect.any(String), lastModelAt: expect.any(Number) });

      Reflect.apply(Reflect.get(head, "finish"), head, [false, "API Error: Connection refused (ECONNREFUSED)"]);
      expect(bot.outage?.lostSession).toEqual(session);
      bot.networkRestored();
      await vi.waitFor(() => expect(bot.turn?.sent).toBe(true));
      expect(bot.outage).toBeNull();
      expect(bot.session).toEqual(session);
      expect(Reflect.get(bot.head!, "config")).toMatchObject({ sessionId: session.sessionId, resume: true });
    } finally { await core.shutdown(); }
  });

  it.each([
    { open: true, silent: false, legacy: false }, { open: true, silent: true, legacy: false },
    { open: false, silent: false, legacy: false }, { open: true, silent: false, legacy: true },
  ])("resumes an established coordinator and keeps app workers ($open, $silent, legacy $legacy)", async ({ open, silent, legacy }) => {
    const { bot, head, turn, parent, core, tool, send } = await activeWorkflow();
    try {
      const handlers = Reflect.get(head, "handlers") as HeadHandlers;
      const sessionId = bot.session.sessionId;
      handlers.onItem({ kind: "init", sessionId });
      await tool("app_handoff", { name: "Compare", instructions: "Read results." });
      bot.finishTurn(turn, "done");
      await turn.done;
      expect(bot.profile.workflow?.review).toMatchObject({ state: "approved", launch: "settled" });
      if (legacy) delete bot.profile.workflow!.review;
      if (open) {
        await send({ type: "chat.send", botId: bot.id, text: "Proceed to the next reports." });
        await vi.waitFor(() => expect(bot.turn?.sent).toBe(true));
      }
      expect(!!bot.turn?.open).toBe(open);
      const workers = bot.claudeWorkerHost!.core;
      const cancel = vi.spyOn(workers, "cancelManaged");
      const crash = vi.spyOn(bot.options, "workflowCrash");
      Reflect.apply(Reflect.get(head, "finish"), head, [false, "API Error: Connection refused (ECONNREFUSED)", silent]);
      expect(crash).not.toHaveBeenCalled();
      expect(bot.outage?.lostSession?.sessionId).toBe(sessionId);
      bot.networkRestored();
      await vi.waitFor(() => expect(bot.turn?.sent).toBe(true));
      expect(bot.outage).toBeNull();
      expect(bot.session.sessionId).toBe(sessionId);
      expect(bot.profile.workflow?.endedAt).toBeUndefined();
      expect(parent.lines().find(line => line.workflow)?.workflow?.snapshot).toBeUndefined();
      expect(cancel).not.toHaveBeenCalled();
      expect(bot.view().subagentRows).toContainEqual(expect.objectContaining({ title: "Compare", status: "running" }));
    } finally { await core.shutdown(); }
  });
});

describe("uncertain Workflow launch recovery", () => {
  it.each(["connection result", "network exit", "passing API error"] as const)("does not dispatch new work after %s", async mode => {
    const { bot, head, core } = await activeWorkflow();
    const sessionId = bot.session.sessionId;
    vi.stubEnv("BOTLING_API_RETRY_MS", "10");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const handlers = Reflect.get(head, "handlers") as HeadHandlers;
      handlers.onItem({ kind: "init", sessionId: bot.session.sessionId });
      if (mode === "network exit") {
        Reflect.apply(Reflect.get(head, "finish"), head, [false, "API Error: Connection refused (ECONNREFUSED)"]);
      } else {
        if (mode === "connection result") handlers.onItem({ kind: "connectionLost", parent: null });
        handlers.onItem({ kind: "result", ok: false, subtype: "success", text: "", error: "provider unavailable",
          ...(mode === "passing API error" ? { apiPassing: true } : {}) });
      }
      bot.networkRestored();
      await vi.advanceTimersByTimeAsync(10);
      expect(head.send).toHaveBeenCalledTimes(1);
      expect(bot.session.sessionId).toBe(sessionId);
      if (bot.head !== head) expect(bot.head?.send).toBeUndefined();
      expect(bot.turn).toBeNull();
      expect(bot.outage).toBeNull();
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      await core.shutdown();
    }
  });

  it("drops an API retry timer when launch becomes uncertain before it fires", async () => {
    const { bot, head, turn, core } = await activeWorkflow();
    const workflow = bot.profile.workflow!;
    const attempted = workflow.review!;
    vi.stubEnv("BOTLING_API_RETRY_MS", "10");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      workflow.review = { ...attempted, launch: "settled" } as typeof attempted;
      expect(bot.progress.retryApiLater(turn)).toBe(true);
      workflow.review = attempted;
      await vi.advanceTimersByTimeAsync(10);
      expect(head.send).toHaveBeenCalledTimes(1);
      expect(bot.turn).toBeNull();
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      await core.shutdown();
    }
  });

  it("drops recovery already admitted when launch becomes uncertain before send", async () => {
    const { bot, head, turn, core } = await activeWorkflow();
    const workflow = bot.profile.workflow!;
    const attempted = workflow.review!;
    try {
      bot.finishTurn(turn, "failed", "Fixture failure");
      workflow.review = { ...attempted, launch: "settled" } as typeof attempted;
      const drain = deferred();
      bot.turns.draining = { ...drain, head };
      bot.progress.recordOutage({ turnFailed: true });
      bot.networkRestored();
      const queued = bot.queue[0];
      expect(queued).toMatchObject({ origin: "app", sent: false });
      workflow.review = attempted;
      bot.turns.draining = null;
      drain.resolve();
      bot.next();
      await vi.waitFor(() => expect(bot.turn === null || bot.turn.sent).toBe(true));
      expect(head.send).toHaveBeenCalledTimes(1);
    } finally { await core.shutdown(); }
  });

  it("rechecks automatic recovery after an asynchronous head reconfiguration", async () => {
    const { bot, head, turn, core } = await activeWorkflow();
    const workflow = bot.profile.workflow!;
    const attempted = workflow.review!;
    const applying = deferred<boolean>();
    try {
      bot.finishTurn(turn, "failed", "Fixture failure");
      workflow.review = { ...attempted, launch: "settled" } as typeof attempted;
      bot.restarts.modelSettingsPending = true;
      const switchInPlace = vi.spyOn(bot.headRun, "switchInPlace").mockReturnValueOnce(applying.promise);
      bot.progress.recordOutage({ turnFailed: true });
      bot.networkRestored();
      expect(switchInPlace).toHaveBeenCalledOnce();
      const recovery = bot.turn!;
      expect(recovery.sent).toBe(false);
      workflow.review = attempted;
      bot.restarts.modelSettingsPending = false;
      applying.resolve(true);
      await expect(recovery.done).resolves.toBe("failed");
      expect(head.send).toHaveBeenCalledTimes(1);
    } finally {
      applying.resolve(false);
      await core.shutdown();
    }
  });

  it("requires explicit review of the same plan and restores recovery for later work", async () => {
    const { bot, head, turn, core, parent, send, dataDir } = await activeWorkflow();
    const planId = turn.userId!;
    const control = { type: "workflow.control", botId: parent.id, subBotId: bot.id, action: "reconcile", planId };
    try {
      await expect(Promise.resolve().then(() => send(control))).rejects.toMatchObject({ code: "conflict" });
      bot.finishTurn(turn, "failed", "Provider outcome unknown");
      await send({ type: "chat.send", botId: bot.id, text: "What did you already do?" });
      await vi.waitFor(() => expect(bot.turn?.sent).toBe(true));
      bot.finishTurn(bot.turn!, "done");
      expect(bot.profile.workflow?.review).toMatchObject({ state: "approved", launch: "attempted" });
      await expect(send({ ...control, planId: randomUUID() })).rejects.toMatchObject({ code: "conflict" });
      await expect(send({ ...control, botId: bot.id })).rejects.toMatchObject({ code: "not_found" });
      const sends = vi.mocked(head.send).mock.calls.length;
      const file = Layout.projectsFile(dataDir);
      renameSync(file, file + ".original");
      mkdirSync(file);
      try {
        await expect(send(control)).rejects.toThrow();
        expect(bot.profile.workflow?.review).not.toHaveProperty("reconciled");
        expect(head.send).toHaveBeenCalledTimes(sends);
      } finally {
        rmdirSync(file);
        renameSync(file + ".original", file);
      }
      await expect(Promise.all([send(control), send(control)])).resolves.toEqual([{ ok: true }, { ok: true }]);
      expect(head.send).toHaveBeenCalledTimes(sends);
      expect(loadProjects(dataDir).projects.find(row => row.id === bot.id)?.workflow?.review)
        .toMatchObject({ state: "approved", launch: "attempted", reconciled: true });
      await send({ type: "chat.send", botId: bot.id, text: "Continue only the pending check." });
      await vi.waitFor(() => expect(bot.turn?.sent).toBe(true));
      bot.headRun.sessionStarted();
      expect(bot.swapEntries(true)).toContainEqual(expect.objectContaining({ continue: true }));
      const failed = bot.turn!;
      const restore = bot.progress.networkRestored.bind(bot.progress);
      const handlers = Reflect.get(head, "handlers") as HeadHandlers;
      handlers.onItem({ kind: "connectionLost", parent: null });
      handlers.onItem({ kind: "result", ok: false, subtype: "success", text: "", error: "provider unavailable" });
      await failed.done;
      restore();
      expect(head.send).toHaveBeenCalledTimes(sends + 2);
      expect(vi.mocked(head.send).mock.calls.filter(([, id]) => id === planId)).toHaveLength(1);
    } finally { await core.shutdown(); }
  });
});

describe("project bot workflow tools", () => {
  const startTool = "app_workflow_start";
  const moveTool = "app_workflow_move_workers";
  const taskTool = "app_workflow_handoff";
  const goal = "Compare the two results";
  const task = "Verify the calculation in the appendix.";
  const movedWork = "Read the appendix";

  function openProjectTool(bot: Bot) {
    bot.send("Organize the work into a workflow.");
    return vi.waitFor(() => expect(bot.turn?.sent).toBe(true)).then(() => callTool(bot));
  }

  async function startFromBot(core: Core, tool: ReturnType<typeof callTool>) {
    const request = { goal, requestId: randomUUID() };
    const result = await tool(startTool, request) as { subBotId: string; messageId: string };
    const bot = core.bot(result.subBotId);
    await vi.waitFor(() => expect(bot.turn?.sent).toBe(true));
    return { request, result, bot };
  }

  it.each([false, true])("passes the original Codex project session to its head (restart recovery=%s)", async recovery => {
    const { core, id, dataDir } = await setup(false, false, "codex");
    try {
      const parent = core.bot(id);
      const sessionId = parent.session.sessionId;
      const thread = "original-project-thread";
      const threads = new CodexThreads(join(dataDir, "codex-threads"));
      threads.save(thread, sessionId);
      // The project-specific stamp makes this probe fail if BotHead validates it as a non-project coordinator.
      threads.markManaged(thread, sessionId, recovery);
      parent.session = { sessionId, started: true };
      parent.briefing = false;
      parent.restartRecovery = recovery;
      if (recovery) {
        parent.restartProviderTurn = "uninterrupted-provider-turn";
        parent.restartWorkersSince = 123;
      }
      const head = parent.ensureHead();
      expect(Reflect.get(head, "config")).toMatchObject({
        projectWorkflow: true, resume: true, sessionId, strictResume: recovery, threads: { folder: threads.folder },
        ...(recovery ? { restartTurn: "uninterrupted-provider-turn", restartRecovery: 123 } : {}),
      });
      expect(parent.session.sessionId).toBe(sessionId);
    } finally { await core.shutdown(); }
  });

  it("rejects project workflow calls from guest, plugin, tidy, completed and replaced-head turns", async () => {
    const { core, id, siblingId } = await setup();
    try {
      const parent = core.bot(id);
      const tool = await openProjectTool(parent);
      const oldHead = parent.head!;
      const turn = parent.turn!;
      const original = { ...turn };
      const args = { goal, requestId: randomUUID() };
      for (const ineligible of [{ guest: {} }, { plugin: "probe" }, { origin: "tidy" }, { sent: false }, { open: false }]) {
        Object.assign(turn, ineligible);
        try { await expect(tool(startTool, args)).rejects.toThrow(/active project coordinator/); }
        finally { Object.assign(turn, original); delete turn.guest; delete turn.plugin; }
      }
      parent.head = turn.head = core.bot(siblingId).ensureHead();
      try { await expect(tool(startTool, args)).rejects.toThrow(/no longer active/); }
      finally { parent.head = turn.head = oldHead; }
      core.bots.delete(id);
      try { await expect(tool(startTool, args)).rejects.toThrow(/active project coordinator/); }
      finally { core.bots.set(id, parent); }
      parent.finishTurn(turn, "done");
      await expect(tool(startTool, args)).rejects.toThrow(/no longer active|active project coordinator/);
      expect(parent.lines().some(line => line.workflow)).toBe(false);
    } finally { await core.shutdown(); }
  });

  it("exposes the tools only in project coordinator inventories on every supported engine", () => {
    for (const engine of ["claude", "codex", "agy"] as const) {
      const names = (tools: ReturnType<typeof appTools>) => tools.map(tool => tool.name);
      for (const name of [startTool, moveTool, taskTool]) {
        expect(names(appTools(engine, { projectWorkflow: true }))).toContain(name);
        expect(names(appTools(engine))).not.toContain(name);
        expect(names(appTools(engine, { workflow: true, projectWorkflow: true }))).not.toContain(name);
        expect(names(workerAppTools(engine))).not.toContain(name);
      }
    }
  });

  it("opens one workflow card per request and still requires the user to press Start", async () => {
    const { core, id, send } = await setup();
    try {
      const parent = core.bot(id);
      const tool = await openProjectTool(parent);
      expect(toolNames(parent)).toEqual(expect.arrayContaining([startTool, moveTool, taskTool]));
      await expect(tool(startTool, { goal })).rejects.toThrow(/valid/i);
      await expect(tool(startTool, { goal, requestId: randomUUID(), engine: "unknown" })).rejects.toThrow(/valid/i);
      await expect(parent.botTool(startTool, { goal, requestId: randomUUID() }, "worker")).rejects.toThrow(/project coordinator/i);
      const { request, result, bot } = await startFromBot(core, tool);
      expect(await tool(startTool, request)).toEqual(result);
      expect(parent.lines().filter(line => line.workflow?.subBotId === bot.id)).toHaveLength(1);
      expect(bot.profile.workflow?.review?.state).toBe("planning");
      expect(core.bot(id).options.wakeNote?.()).toContain(`subBotId="${bot.id}"`);
      const coordinator = callTool(bot);
      await expect(coordinator(startTool, { goal, requestId: randomUUID() })).rejects.toThrow(/project/i);
      await expect(coordinator("app_handoff", { instructions: "Premature work" })).rejects.toThrow(/confirm/i);
      const handoff = { subBotId: bot.id, task, requestId: randomUUID() };
      await expect(tool(taskTool, handoff)).rejects.toThrow(/confirm/i);
      await expect(tool(moveTool, { subBotId: bot.id, taskIds: ["one"] })).rejects.toThrow(/confirm/i);
      await confirmPlan(bot, send);
      await expect(callTool(bot)("app_handoff", { instructions: "Approved work" })).resolves.toBeDefined();
    } finally { await core.shutdown(); }
  });

  it("delivers a task to the owning workflow once and refuses missing, foreign and ended workflows", async () => {
    const { core, id, siblingId, send } = await setup();
    try {
      const tool = await openProjectTool(core.bot(id));
      const foreign = await openProjectTool(core.bot(siblingId));
      const { bot } = await startFromBot(core, tool);
      const handoff = { subBotId: bot.id, task, requestId: randomUUID() };
      await confirmPlan(bot, send);
      await expect(foreign(taskTool, handoff)).rejects.toThrow(/available/i);
      await expect(tool(taskTool, { ...handoff, subBotId: randomUUID() })).rejects.toThrow(/available/i);
      await expect(tool(taskTool, { ...handoff, requestId: undefined })).rejects.toThrow(/valid/i);
      const receipt = await tool(taskTool, handoff);
      expect(await tool(taskTool, handoff)).toEqual(receipt);
      await expect(tool(taskTool, { ...handoff, task: "A different task" })).rejects.toThrow(/requestId/i);
      expect(bot.lines().filter(line => line.role === "relay" && line.text === task)).toHaveLength(1);
      bot.finishTurn(bot.turn!, "done");
      await vi.waitFor(() => expect(vi.mocked(bot.head!.send).mock.lastCall?.[0]).toContain(task));
      await send({ type: "workflow.control", botId: id, subBotId: bot.id, action: "stop" });
      await expect(tool(taskTool, { ...handoff, requestId: randomUUID() })).rejects.toThrow(/ended/i);
    } finally { await core.shutdown(); }
  });

  it("moves a running worker to the workflow group and routes its reports and notes to the new owner", async () => {
    const { core, id, siblingId, send } = await setup();
    try {
      const parent = core.bot(id);
      const other = core.bot(siblingId);
      const tool = await openProjectTool(parent);
      const foreign = await openProjectTool(other);
      const { bot } = await startFromBot(core, tool);
      await confirmPlan(bot, send);
      await expect(foreign(moveTool, { subBotId: bot.id, taskIds: ["one"] })).rejects.toThrow(/available/i);
      await expect(tool(moveTool, { subBotId: bot.id, taskIds: [] })).rejects.toThrow(/valid/i);
      const worker = await tool("app_handoff", { instructions: movedWork, group: "Previous job" }) as { task_id: string };
      const foreignWorker = await foreign("app_handoff", { instructions: "Other work" }) as { task_id: string };
      const taskId = worker.task_id;
      const owner = () => core.agents.byHostBot(id, taskId)?.owner.botId;
      expect(owner()).toBe(id);
      await expect(tool(moveTool, { subBotId: bot.id, taskIds: [taskId, foreignWorker.task_id] })).rejects.toThrow(/worker/i);
      expect(owner()).toBe(id);
      await expect(tool(moveTool, { subBotId: bot.id, taskIds: [taskId] })).resolves.toMatchObject({ ownerBotId: bot.id });
      expect(owner()).toBe(bot.id);
      expect(bot.view().subagentRows).toContainEqual(expect.objectContaining({ id: taskId, group: expect.objectContaining({ title: bot.profile.name }), status: "running" }));
      await expect(tool(moveTool, { subBotId: bot.id, taskIds: [taskId] })).rejects.toThrow(/owner/i);
      parent.onWorkerOutput({ kind: "workerNote", id: taskId, run: 1, engine: "claude", noteKind: "report", name: "Appendix", message: "Calculation found.", files: [] });
      expect(bot.lines().some(line => line.text.includes("Calculation found."))).toBe(true);
      expect(parent.lines().some(line => line.text.includes("Calculation found."))).toBe(false);
      parent.onWorkerOutput({ kind: "workerReport", id: taskId, run: 1, engine: "claude", status: "completed", report: "Appendix verified." });
      const report = bot.queue.find(turn => turn.words.includes("Appendix verified."));
      expect(report).toBeDefined();
      expect(parent.queue.some(turn => turn.words.includes("Appendix verified."))).toBe(false);

      const extra = await tool("app_handoff", { instructions: "Running while workflow ends" }) as { task_id: string };
      await tool(moveTool, { subBotId: bot.id, taskIds: [extra.task_id] });
      const entered = deferred();
      const release = deferred();
      const workerCore = parent.claudeWorkerHost!.core;
      const cancel = workerCore.cancelManaged.bind(workerCore);
      vi.spyOn(workerCore, "cancelManaged").mockImplementationOnce(async workerId => {
        entered.resolve();
        await release.promise;
        return cancel(workerId);
      });
      const followup = { type: "agent.message", botId: bot.id, subagentId: extra.task_id, text: "Keep working" };
      const ending = send({ type: "workflow.control", botId: id, subBotId: bot.id, action: "stop" });
      try {
        await Promise.race([entered.promise, ending]);
        await expect(tool(taskTool, { subBotId: bot.id, task, requestId: randomUUID() })).rejects.toThrow(/ending/i);
        await expect(send(followup)).rejects.toThrow(/not accepting/i);
        await expect(tool(moveTool, { subBotId: bot.id, taskIds: [foreignWorker.task_id] })).rejects.toThrow(/ending/i);
      } finally {
        release.resolve();
        await ending;
      }
      await expect(send(followup)).rejects.toThrow(/not accepting/i);
      expect(core.agents.byHostBot(id, extra.task_id)?.state).toBe("stopped");
      expect(core.agents.byHostBot(id, taskId)?.state).toBe("stopped");
      expect(parent.lines().find(line => line.workflow?.subBotId === bot.id)?.workflow?.snapshot?.workers)
        .toContainEqual(expect.objectContaining({ id: taskId, status: "stopped" }));
      await expect(tool(moveTool, { subBotId: bot.id, taskIds: [taskId] })).rejects.toThrow(/ended/i);
    } finally { await core.shutdown(); }
  });

  it("refuses a finished worker, and does not move any other workers in the same request", async () => {
    const { core, id, send } = await setup();
    try {
      const parent = core.bot(id);
      const tool = await openProjectTool(parent);
      const { bot } = await startFromBot(core, tool);
      await confirmPlan(bot, send);
      const { task_id: finished, run } = await tool("app_handoff", { instructions: "Finished work" }) as { task_id: string; run: number };
      await tool("app_cancel_task", { task_id: finished, run });
      const { task_id: running } = await tool("app_handoff", { instructions: "Running work" }) as { task_id: string };
      await expect(tool(moveTool, { subBotId: bot.id, taskIds: [running, finished] })).rejects.toThrow(/running/i);
      expect(core.agents.byHostBot(id, running)?.owner.botId).toBe(id);
      expect(core.agents.byHostBot(id, finished)?.owner.botId).toBe(id);
    } finally { await core.shutdown(); }
  });
  async function projectWithWorkflow() {
    const fixture = await setup();
    const parent = fixture.core.bot(fixture.id);
    const tool = await openProjectTool(parent);
    const { bot } = await startFromBot(fixture.core, tool);
    const startWorker = async (instructions: string) => (await tool("app_handoff", { instructions }) as { task_id: string }).task_id;
    const moveTo = (ids: string[]) => fixture.core.groupAgents(parent.id, ids, { kind: "bot", botId: bot.id }, { runningOwned: true });
    return { ...fixture, parent, tool, bot, startWorker, moveTo };
  }

  it("guards direct group moves to an unconfirmed, ending or ended workflow and out of an ending workflow", async () => {
    const { core, id, send, bot, parent, startWorker, moveTo } = await projectWithWorkflow();
    try {
      const adopted = await startWorker("Adopt before stop");
      const waiting = await startWorker("Keep outside");
      await expect(moveTo([adopted])).rejects.toThrow(/confirm/i);
      await confirmPlan(bot, send);
      await moveTo([adopted]);
      const entered = deferred();
      const release = deferred();
      const workerCore = parent.claudeWorkerHost!.core;
      const cancel = workerCore.cancelManaged.bind(workerCore);
      vi.spyOn(workerCore, "cancelManaged").mockImplementationOnce(async workerId => {
        entered.resolve();
        await release.promise;
        return cancel(workerId);
      });
      const ending = send({ type: "workflow.control", botId: id, subBotId: bot.id, action: "stop" });
      try {
        await Promise.race([entered.promise, ending]);
        await expect(moveTo([waiting])).rejects.toThrow(/ending/i);
        await expect(core.groupAgents(bot.id, [adopted], { kind: "back" })).rejects.toThrow(/ending/i);
        expect(core.agents.byHostBot(id, adopted)?.owner.botId).toBe(bot.id);
      } finally {
        release.resolve();
        await ending;
      }
      await expect(moveTo([waiting])).rejects.toThrow(/ended/i);
      expect(core.agents.byHostBot(id, waiting)?.owner.botId).toBe(id);
    } finally { await core.shutdown(); }
  });

  it("refuses native sidechains and enforces the workflow worker limit at the group boundary", async () => {
    const { core, id, send, bot, parent, startWorker, moveTo } = await projectWithWorkflow();
    try {
      await confirmPlan(bot, send);
      const sidechain = "native-sidechain";
      parent.workers.onSubagentItem({
        kind: "subagentStarted", id: sidechain, description: "Native", prompt: "Read", type: null, background: true,
      });
      expect(core.agents.byHostBot(id, sidechain)?.host.kind).toBe("claude-sidechain");
      await expect(moveTo([sidechain])).rejects.toThrow(/only app-managed/i);
      const outside = await startWorker("Ninth worker");
      const tool = callTool(bot);
      for (let index = 0; index < 8; index++) await tool("app_handoff", { instructions: `Step ${index}` });
      await expect(moveTo([outside])).rejects.toThrow(/at most 8 active workers/i);
      expect(core.agents.byHostBot(id, outside)?.owner.botId).toBe(id);
    } finally { await core.shutdown(); }
  });

  it("rolls back a live move if one host is unavailable, then tells the existing coordinator about each moved worker", async () => {
    const { core, id, send, parent, bot, startWorker, moveTo } = await projectWithWorkflow();
    try {
      await confirmPlan(bot, send);
      const first = await startWorker("First");
      const second = await startWorker("Second");
      const set = parent.workers.setWorkerOwner.bind(parent.workers);
      const host = vi.spyOn(parent.workers, "setWorkerOwner").mockImplementation((worker, owner) =>
        worker === second ? null : set(worker, owner));
      try { await expect(moveTo([first, second])).rejects.toThrow(/host is unavailable/i); }
      finally { host.mockRestore(); }
      expect(core.agents.pendingMoves).toHaveLength(0);
      expect(core.agents.byHostBot(id, first)?.owner.botId).toBe(id);
      expect(core.agents.byHostBot(id, second)?.owner.botId).toBe(id);
      expect(parent.claudeWorkerHost!.core.get(first)?.owner).toBeUndefined();
      const tell = vi.spyOn(bot, "queueNote");
      await expect(moveTo([first, second])).resolves.toMatchObject({ ownerBotId: bot.id });
      expect(tell).toHaveBeenCalledWith(expect.stringContaining(first));
      expect(tell).toHaveBeenCalledWith(expect.stringContaining(second));
    } finally { await core.shutdown(); }
  });

  it.each(["review", "ended"] as const)("holds queued worker messages while the workflow is blocked by %s", async blocked => {
    const { core, id, send, parent, bot, startWorker, moveTo } = await projectWithWorkflow();
    try {
      await confirmPlan(bot, send);
      const worker = await startWorker("Worker with queued follow-up");
      const { agentIds: [agentId] } = await moveTo([worker]);
      const workflow = bot.profile.workflow!;
      if (blocked === "review") workflow.review = { state: "planning" };
      else workflow.endedAt = Date.now();
      await expect(send({ type: "agent.message", botId: bot.id, subagentId: worker, text: "Try again" })).rejects.toThrow(/not accepting/i);
      core.agents.queueMessage(agentId!, { text: "Queued earlier", from: bot.profile.name });
      const dispatch = vi.spyOn(parent.workers, "commandWorker");
      parent.onWorkerOutput({ kind: "workerReport", id: worker, run: 1, engine: "claude", status: "completed", report: "Work done." });
      expect(core.agents.get(agentId!)?.relay.report).toMatchObject({ run: 1 });
      expect(dispatch).not.toHaveBeenCalled();
      expect(core.agents.get(agentId!)?.relay.pendingMessages).toMatchObject([{ text: "Queued earlier" }]);
      expect(core.agents.byHostBot(id, worker)?.owner.botId).toBe(bot.id);
    } finally { await core.shutdown(); }
  });

  it.each(["complete", "fail", "remove"] as const)("cleans up the adopted worker on %s", async action => {
    const { core, id, send, parent, bot, startWorker, moveTo } = await projectWithWorkflow();
    try {
      await confirmPlan(bot, send);
      const worker = await startWorker("Adopted cleanup");
      await moveTo([worker]);
      const cancel = vi.spyOn(parent.claudeWorkerHost!.core, "cancelManaged");
      if (action === "complete") {
        await expect(callTool(bot)("app_workflow_finish", { summary: "Work complete." })).resolves.toEqual({ finished: true });
        expect(bot.profile.workflow?.outcome).toBe("completed");
      } else if (action === "fail") {
        await failWorkflow(core, bot);
        expect(bot.profile.workflow?.outcome).toBe("failed");
      } else {
        cancel.mockResolvedValueOnce(false);
        await failWorkflow(core, bot);
        expect(bot.profile.workflow?.outcome).toBe("failed");
        expect(core.agents.byHostBot(id, worker)?.state).toBe("running");
        await send({ type: "workflow.control", botId: id, subBotId: bot.id, action: "remove" });
        expect(core.bots.has(bot.id)).toBe(false);
      }
      expect(cancel).toHaveBeenCalledWith(worker);
      expect(cancel).toHaveBeenCalledTimes(action === "remove" ? 2 : 1);
      expect(core.agents.byHostBot(id, worker)?.state).toBe("stopped");
    } finally { await core.shutdown(); }
  });

});
