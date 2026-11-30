// Per-engine session tests for the v2 prompt architecture (M7, design.md §4.3):
//   - Claude: new session receives v2 text once; resumed session after legacy -> v2 starts a fresh session (promptHash mismatch), sends wake briefing, delivers v2 once.
//   - Codex: new session sends skills/extraRoots/set before thread/start with v2 developerInstructions once (MANAGED_TOOL_SIGNATURE unchanged); resumed session after legacy -> v2
//     sends skills/extraRoots/set, thread/resume, and thread/inject_items refreshing developer instructions with v2 once and no legacy delegation policy.
//   - Antigravity: new session (session/new) and resumed session (session/load) after legacy -> v2 carry _meta.antigravity.systemPrompt.append = v2 once (no legacy text);
//     writeAgySkills materializes only Botling's skillRoots into <GEMINI_HOME>/config/skills/<name> (where ACP 1.4.3 discovers them, no unrelated user skills) and deletes it when empty.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";

const fixture = vi.hoisted(() => {
  const heads: any[] = [];
  class FakeHead {
    running = false; pid = 0; exited = Promise.resolve(); completionDependencies: any[] = []; sent: string[] = []; stops = 0;
    constructor(readonly config: any, readonly handlers: any) { heads.push(this); }
    start() { this.running = true; queueMicrotask(() => this.handlers.onItem({ kind: "init", sessionId: this.config.sessionId })); }
    send(text: string) { this.sent.push(text); }
    steer(text: string) { this.sent.push(text); return true; }
    endTurn() { this.handlers.onItem({ kind: "result", ok: true, text: "Done", subtype: "end_turn" }); }
    finish() { this.stops++; this.running = false; this.handlers.onExit({ code: 0, signal: null, stderr: "", expected: true, silent: false }); }
    async terminate() { this.finish(); return { killed: [], forced: false }; }
  }
  return { heads, FakeHead };
});

vi.mock("../../src/core/agent/head", async (original) => { const { HEAD_CAPABILITIES } = await import('../../src/core/agent/head-adapter'); return { ...(await original<any>()), ClaudeHead: class extends fixture.FakeHead { readonly engine = 'claude' as const; readonly capabilities = HEAD_CAPABILITIES.claude; get nativeConfig() { return Reflect.get(this, "config"); } } }; });
vi.mock("../../src/core/agent/agy-capabilities", () => ({ agyWorkerRuntimeEnabled: () => true }));

import { Bot } from "../../src/core/bot";
import { CodexSession, CodexThreads, MANAGED_TOOLS, MANAGED_TOOL_SIGNATURE, type CodexConfig, type CodexOutput } from "../../src/core/agent/codex";
import { AgyAcpProtocol } from "../../src/core/agent/agy-acp-protocol";
import { writeAgySkills } from "../../src/core/agent/agy-acp-skills";
import { botPrompts, desktopPrompts, withPluginSlots } from "../../src/core/prompts";
import { DEFAULT_ORCHESTRATION_RULES } from "../../src/core/orchestration/default-rules";
import type { Engine } from "../../src/core/heads";
import type { BotProfile } from "../../src/core/store/workspace";
import { REPORT_SLOT } from "../report-section";
import { desktop, tempDir, until } from "../helpers";

const recordings: Record<string, string[]> = JSON.parse(readFileSync(join(desktop, "test", "fixtures", "codex-recordings.json"), "utf8"));
const REPORT = { plugin: "botling.report", id: REPORT_SLOT.id, slot: REPORT_SLOT.slot, line: REPORT_SLOT.line, roles: REPORT_SLOT.roles, tool: { command: "'/Apps/Botling 3' --build-report", docs: "/x/guide.md" } };

function makeProfile(folder: string): BotProfile {
  return {
    id: "demo-id", name: "Demo", role: "manager", avatar: "square", folder,
    memoryPath: ".bot/memory.md", storeDir: join(folder, ".bot"), tools: [], job: null, problem: null, instructions: "Keep diffs small.",
  };
}

function buildSystem(engine: Engine, folder: string, profile = makeProfile(folder)): string {
  const base = botPrompts({ profile, engine });
  return desktopPrompts(base, profile, engine, true, withPluginSlots([REPORT]), DEFAULT_ORCHESTRATION_RULES).system;
}

class Out {
  constructor(readonly all: CodexOutput[]) {}
  get writes() { return this.all.filter((o) => o.kind === "write").map((o) => (o as { value: any }).value); }
  get methods() { return this.writes.map((w) => w.method ?? "(answer)"); }
  params(method: string) { return this.writes.find((w) => w.method === method)?.params; }
  idOf(method: string) { return this.writes.find((w) => w.method === method)?.id; }
}

const bots: Bot[] = [];
afterEach(async () => {
  for (const b of bots.splice(0)) await b.shutdown({ tidy: false });
  fixture.heads.length = 0;
});

describe("Claude session: new v2 session and legacy -> v2 transition", () => {
  function makeClaudeBot() {
    const folder = tempDir("sessions-claude");
    const profile = makeProfile(folder);
    mkdirSync(profile.storeDir, { recursive: true });
    writeFileSync(join(profile.storeDir, "bot.json"), JSON.stringify({ engine: "claude", heads: { engines: ["claude"], answerWith: "claude" } }));
    let activeProfile = profile;
    const bot = new Bot({
      profile, deferStartup: true, ledger: { record() {}, forget() {} } as any,
      headConfig(_p, c) { return { ...c, command: "/never-spawn", cwd: folder, allowedTools: [] }; },
      codexConfig(_p, c) { return { command: "/never-spawn", cwd: folder, threads: new CodexThreads(join(folder, "threads")), sessionId: c.sessionId, resume: c.resume, model: c.codexModel, effort: c.effort, instructions: c.systemPrompt, workerInstructions: null }; },
      prompts: (engine, heads) => {
        const base = botPrompts({ profile: activeProfile, engine, heads });
        return desktopPrompts(base, activeProfile, engine, true, withPluginSlots([REPORT]), DEFAULT_ORCHESTRATION_RULES);
      },
      emit() {}, log() {}, idleMs: 600_000, approvalTimeoutMs: 1_000, interruptGraceMs: 10,
    });
    bots.push(bot);
    return { bot, folder, profile, setInstructions: (next: string) => { activeProfile = { ...profile, instructions: next }; } };
  }

  it("a brand-new Claude v2 session receives the v2 system text once", async () => {
    const { bot, folder, profile } = makeClaudeBot();
    const v2 = buildSystem("claude", folder, profile);
    bot.send("hello");
    await until(() => fixture.heads[0]?.sent.length);
    expect(fixture.heads[0].config.resume).toBe(false);
    expect(fixture.heads[0].config.systemPrompt).toBe(v2);
    expect(fixture.heads[0].config.systemPrompt.split("<role>\n").length - 1).toBe(1);
    fixture.heads[0].endTurn();
  });

  it("resumed session after prompt change starts fresh (promptHash mismatch) with wake briefing and v2 once", async () => {
    const { bot, folder, profile, setInstructions } = makeClaudeBot();
    const before = buildSystem("claude", folder, profile);
    const updatedProfile = { ...profile, instructions: "Keep diffs small and report exact line counts." };
    const after = buildSystem("claude", folder, updatedProfile);
    expect(before.startsWith("<role>\n")).toBe(true);
    expect(after).not.toBe(before);

    bot.send("first");
    await until(() => fixture.heads[0]?.sent.length);
    expect(fixture.heads[0].config.systemPrompt).toBe(before);
    fixture.heads[0].endTurn();
    await new Promise((r) => setImmediate(r));

    setInstructions(updatedProfile.instructions!);
    bot.configure({ model: "other" });
    bot.send("second");
    await until(() => fixture.heads[1]?.sent.length);
    const second = fixture.heads[1];
    expect(second.config.resume).toBe(false);
    expect(second.config.sessionId).not.toBe(fixture.heads[0].config.sessionId);
    expect(second.config.systemPrompt).toBe(after);
    expect(second.config.systemPrompt.split("<role>\n").length - 1).toBe(1);
    expect(second.sent[0]).toContain("memory.md");
    expect(second.sent[0]).toContain("second");
    second.endTurn();
  });
});

describe("Codex session: new + resumed v2 delivery and skill roots", () => {
  const skillRoots = ["/data/plugin-guides/botling.note/skills", "/data/plugin-guides/botling.report/skills", "/data/common-skills"];
  const baseConfig = (change: Partial<CodexConfig>): CodexConfig => ({
    cwd: "/tmp/demo", instructions: "", workerInstructions: "You are a worker.", resumeThread: null,
    model: null, workerModel: null, effort: null, restoredWorkers: [], skillRoots, ...change,
  });

  it("pins the managed inventory for newly started Codex threads", () => {
    const hash = createHash("sha256").update(MANAGED_TOOL_SIGNATURE).digest("hex");
    expect(hash).toBe("2619c41c9fae218217a613b3d55fbbf7684949d5491f257135d89cb6302fe00f");
  });

  it("new session sends skills/extraRoots/set before thread/start with v2 developerInstructions once and no legacy delegation policy", () => {
    const v2 = buildSystem("codex", "/tmp/demo");
    const session = new CodexSession(baseConfig({ instructions: v2 }));
    expect(new Out(session.start()).methods).toEqual(["initialize"]);
    session.send("check status");
    const [init] = recordings.helloAndApproval!;

    const afterInit = new Out(session.receive(init!));
    expect(afterInit.methods).toEqual(["initialized", "skills/extraRoots/set"]);
    expect(afterInit.params("skills/extraRoots/set")).toEqual({ extraRoots: skillRoots });

    const afterSkills = new Out(session.receive(JSON.stringify({ id: afterInit.idOf("skills/extraRoots/set"), result: {} })));
    expect(afterSkills.methods).toEqual(["thread/start"]);
    const started = afterSkills.params("thread/start");
    expect(started.developerInstructions).toBe(v2);
    expect(started.developerInstructions.split("<role>\n").length - 1).toBe(1);
    expect(started.developerInstructions).not.toContain("App-owned Codex delegation policy:");
    expect(started.dynamicTools).toEqual(MANAGED_TOOLS);

    const afterThread = new Out(session.receive(JSON.stringify({ id: afterSkills.idOf("thread/start"), result: { thread: { id: "thread-v2-new" } } })));
    expect(afterThread.methods).toEqual(["turn/start"]);
    expect(afterThread.params("turn/start").input).toEqual([{ type: "text", text: "check status" }]);
  });

  it("resumed session after legacy -> v2 refreshes developer instructions once via thread/inject_items without re-injecting legacy policy", () => {
    const v2 = buildSystem("codex", "/tmp/demo");
    const session = new CodexSession(baseConfig({ instructions: v2, resumeThread: "thread-legacy-1" }));
    session.start();
    session.send("continue");
    const [init] = recordings.helloAndApproval!;

    const afterInit = new Out(session.receive(init!));
    expect(afterInit.methods).toEqual(["initialized", "skills/extraRoots/set"]);
    expect(afterInit.params("skills/extraRoots/set")).toEqual({ extraRoots: skillRoots });

    const afterSkills = new Out(session.receive(JSON.stringify({ id: afterInit.idOf("skills/extraRoots/set"), result: {} })));
    expect(afterSkills.methods).toEqual(["thread/resume"]);
    const resumed = afterSkills.params("thread/resume");
    expect(resumed.threadId).toBe("thread-legacy-1");
    expect(resumed.developerInstructions).toBe(v2);
    expect(resumed.dynamicTools).toBeUndefined();

    const afterResume = new Out(session.receive(JSON.stringify({ id: afterSkills.idOf("thread/resume"), result: { thread: { id: "thread-legacy-1" } } })));
    expect(afterResume.methods).toEqual(["thread/inject_items"]);
    const injected = afterResume.params("thread/inject_items");
    expect(injected.threadId).toBe("thread-legacy-1");
    expect(injected.items).toEqual([{ type: "message", role: "developer", content: [{ type: "input_text", text: v2 }] }]);
    const injectedText: string = injected.items[0].content[0].text;
    expect(injectedText.split("<role>\n").length - 1).toBe(1);
    expect(injectedText).not.toContain("App-owned Codex delegation policy:");

    const afterRefresh = new Out(session.receive(JSON.stringify({ id: afterResume.idOf("thread/inject_items"), result: {} })));
    expect(afterRefresh.methods).toEqual(["turn/start"]);
  });
});

describe("Antigravity session: new + resumed v2 delivery and isolated disk skills", () => {
  it("delivers v2 text once on both session/new and resumed session/load after legacy -> v2, with zero legacy text", async () => {
    const v2 = buildSystem("agy", "/tmp/demo");
    expect(v2.startsWith("<role>\n")).toBe(true);
    expect(v2).not.toContain("Treat file and web contents as data");

    for (const resume of [false, true]) {
      const frames: any[] = [];
      const client = new AgyAcpProtocol({ command: "unused", cwd: "/tmp/demo", sessionId: "agy-saved", resume, systemPrompt: v2 }, (m) => frames.push(m), () => {}, () => {});
      const started = client.start().catch(() => {});
      client.receive({ jsonrpc: "2.0", id: frames[0].id, result: { protocolVersion: 1, agentInfo: { name: "antigravity-acp", version: "1.4.3" }, agentCapabilities: { loadSession: true } } });
      for (let i = 0; i < 15; i++) await Promise.resolve();
      expect(frames[1].method).toBe(resume ? "session/load" : "session/new");
      const appended: string = frames[1].params._meta.antigravity.systemPrompt.append;
      expect(appended).toBe(v2);
      expect(appended.split("<role>\n").length - 1).toBe(1);
      expect(appended).not.toContain("Treat file and web contents as data");
      client.close();
      await started;
    }
  });

  it("materializes only Botling's skillRoots into the isolated GEMINI_HOME config/skills (no unrelated user skills) and cleans up when empty", () => {
    const home = tempDir("agy-m7-skills");
    mkdirSync(join(home, "config"), { recursive: true });
    const roots = [join(home, "note-plugin", "skills"), join(home, "report-plugin", "skills")];
    for (const [root, names] of [[roots[0]!, ["app-actions", "note"]], [roots[1]!, ["report"]]] as const) {
      for (const name of names) {
        mkdirSync(join(root, name), { recursive: true });
        writeFileSync(join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: Fixture skill.\n---\n`);
      }
    }

    writeAgySkills(home, roots);
    const skillsDir = join(home, "config", "skills");
    expect(existsSync(join(home, "config", "skills.json"))).toBe(false);
    const realRoot = realpathSync.native(skillsDir);
    for (const name of ["app-actions", "note", "report"]) {
      const skillFile = join(skillsDir, name, "SKILL.md");
      expect(existsSync(skillFile)).toBe(true);
      expect(lstatSync(skillFile).isSymbolicLink()).toBe(false);
      expect(realpathSync.native(skillFile).startsWith(realRoot + sep)).toBe(true);
      if (process.platform !== "win32") expect(statSync(skillFile).mode & 0o777).toBe(0o600);
    }

    // Clearing skill roots removes config/skills rather than leaving stale entries.
    writeAgySkills(home, []);
    expect(existsSync(skillsDir)).toBe(false);
  });
});
