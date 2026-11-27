// The generated instructions. Verbatim Swift parity of the wake / tidy / handoff / resume notes is retired: the bytes of every
// botPrompts + desktopPrompts text are hash-pinned by prompt-matrix.test.ts (test/fixtures/prompt-matrix.json), so this file checks
// the rules that matter in words: who reads the memory file and who has a worker write it, the OK reply, the Codex receipt -> end ->
// report -> checkpoint order, the heads rule, and what each engine is and is not told. prompts-golden.json keeps only the small
// Swift-era data (notes, briefing, reply parser, conductor) that other tests read.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { botPrompts, DEFAULT_HEADS, headsRule, isPlainOK, PAUSE_NOTE, RELAY_PREFIX, TIDY_LEAD, WAKE_LEAD, CORE_SLOT_ENTRIES, codexWorkerInstructions, desktopPrompts, type AppLanguage, type ResultPublishing } from "../../src/core/prompts";
import { FILES_TOUCHED_HANDOFF_RULE, WORKER_LOOKUP_RULE, WORKER_REPORT_BLOCK_RULE } from "../../src/core/prompts/delegation";
import { CLAUDE_WORKER_POLICY } from "../../src/core/agent/claude-workers";
import { composeAgyWorkerStandalone } from "../../src/core/prompt-arch/compose";
import { DEFAULT_ORCHESTRATION_RULES } from "../../src/core/orchestration/default-rules";
import { archiveEntry, reactionIntro, reactionUpdate, recentChat, reportNote, seenReactions } from "../../src/core/briefing";
import type { ChatRecord } from "../../src/core/store/records";
import { desktop } from "../helpers";

const golden = JSON.parse(readFileSync(join(desktop, "test", "fixtures", "prompts-golden.json"), "utf8"));

type Role = "main" | "manager" | "bot";
function promptsFor(role: Role, engine: "claude" | "codex", opts: { language?: AppLanguage; results?: ResultPublishing; dual?: boolean } = {}) {
  return botPrompts({
    profile: {
      name: "Probe", role, folder: "/p/repo", memoryPath: role === "main" ? "memory.md" : ".bot/memory.md",
      job: role === "bot" ? "Read the news at 08:00." : null, instructions: role === "manager" ? "Keep the billing API stable." : null,
    },
    language: opts.language ?? "en",
    results: opts.results ?? "artifactUnlessSensitive",
    heads: opts.dual ? DEFAULT_HEADS : null,
    engine,
  });
}

describe("prompts: the memory notes (wake, tidy, handoff, resume)", () => {
  const roles: Role[] = ["main", "manager", "bot"];
  const memory = (role: Role) => (role === "main" ? "memory.md" : ".bot/memory.md");

  for (const role of roles) {
    it(`${role} on Claude reads and writes its own memory file, and answers OK when done`, () => {
      const { wake, tidy, handoff, resume } = promptsFor(role, "claude");
      expect(wake.startsWith(WAKE_LEAD)).toBe(true);
      expect(wake).toContain(`Read ${memory(role)} before answering`);
      expect(tidy.startsWith(TIDY_LEAD)).toBe(true);
      expect(tidy).toContain(`Update ${memory(role)}`);
      expect(tidy).toContain("under 150 lines");
      expect(handoff).toContain('"In progress" section');
      expect(handoff).toContain(memory(role));
      expect(resume).toContain(`Read ${memory(role)} first`);
      for (const text of [wake, tidy, handoff, resume]) expect(text.startsWith("(App: ") && text.endsWith(")"), text).toBe(true);
      for (const text of [tidy, handoff]) expect(text).toContain("Reply only OK when done.");
      expect(tidy).not.toContain("app_handoff");
    });

    it(`${role} on Codex hands the memory write to a worker and follows receipt, end, report, checkpoint, OK`, () => {
      const { wake, tidy, handoff, resume } = promptsFor(role, "codex");
      expect(wake.startsWith(WAKE_LEAD)).toBe(true);
      expect(wake).toContain("Do not start a worker just to read memory");
      expect(resume).toContain("handover briefing rather than launching a worker only to read memory");
      expect(wake).not.toContain(`Read ${memory(role)}`);
      for (const text of [tidy, handoff]) {
        expect(text).toContain("Use app_handoff to have a worker");
        expect(text).toContain(memory(role));
        expect(text).toContain("app_task_checkpoint");
        expect(text).toContain("reply only OK if the memory was saved");
        expect(text).toContain("do not claim the memory was saved");
      }
      expect(tidy.startsWith(TIDY_LEAD)).toBe(true);
      expect(tidy).toContain("all four section headings, and the limit of 150 lines");
      expect(handoff).toContain("preserve the four-section format");
    });
  }

  it("the memory notes do not depend on the app language or the results setting, and a heads rule is a separate text", () => {
    for (const engine of ["claude", "codex"] as const) for (const role of roles) {
      const base = promptsFor(role, engine);
      for (const other of [promptsFor(role, engine, { language: "zh-Hant" }), promptsFor(role, engine, { results: "localOnly" }), promptsFor(role, engine, { dual: true })]) {
        for (const key of ["wake", "tidy", "handoff", "resume"] as const) expect(other[key], `${role}/${engine}/${key}`).toBe(base[key]);
      }
      expect(base.headsRule).toBe("");
      expect(promptsFor(role, engine, { dual: true }).headsRule).toContain("<handoff to=");
    }
  });

  it("only the Claude head is told about the auto-mode classifier; every system text is the v2 layout", () => {
    const claude = promptsFor("manager", "claude");
    const codex = promptsFor("manager", "codex");
    expect(claude.system).toContain("auto mode classifier");
    for (const text of [codex.system, codex.codexWorkerSystem]) expect(text).not.toContain("auto mode");
    for (const text of [claude.system, codex.system, codex.codexWorkerSystem]) expect(text.startsWith("<role>\n")).toBe(true);
  });
});

describe("prompts: what each engine is told", () => {
  it("the retired <card> tag rule is never told to any engine", () => {
    const profile = { id: "m", name: "P", role: "manager" as const, folder: "/p/repo", memoryPath: ".bot/memory.md", job: null, instructions: "X" };
    for (const engine of ["claude", "codex", "agy"] as const) {
      const plain = botPrompts({ profile, engine, language: "en" });
      expect(desktopPrompts(plain, profile, engine, true, CORE_SLOT_ENTRIES, DEFAULT_ORCHESTRATION_RULES).system).not.toContain("<card title=");
      expect(desktopPrompts(plain, profile, engine, false, CORE_SLOT_ENTRIES, DEFAULT_ORCHESTRATION_RULES).system).not.toContain("<card title=");
    }
  });

  it("every engine's worker text carries the lookup rule exactly once (M7-F02)", () => {
    const count = (text: string, part: string) => text.split(part).length - 1;
    const profile = { name: "Probe", role: "bot" as const, folder: "/fixture", memoryPath: ".bot/memory.md", job: null };
    for (const [engine, text] of [["claude", CLAUDE_WORKER_POLICY], ["agy", composeAgyWorkerStandalone({ cwd: "/fixture" })], ["codex", codexWorkerInstructions(profile, "en")]] as const) {
      expect(count(text, WORKER_LOOKUP_RULE), engine).toBe(1);
    }
    expect(WORKER_LOOKUP_RULE).toContain("Send independent lookups (searches, file reads, symbol lookups) together in one turn; go one at a time only when a lookup needs the result of the one before.");
    // conditional: other users' project folders have no where.mjs, so a worker there must not run it blind
    expect(WORKER_LOOKUP_RULE).toContain("In a checkout that has `desktop/scripts/where.mjs` (Botling's own source), run `node desktop/scripts/where.mjs <name>` from the checkout root first to find where a symbol is defined or used.");
    // workers only: no coordinator text gets it
    for (const engine of ["claude", "codex", "agy"] as const) {
      const prompts = botPrompts({ profile, engine, heads: null, language: "en" });
      expect(prompts.system, engine).not.toContain(WORKER_LOOKUP_RULE);
    }
  });

  it("every engine's worker text asks for the Files touched block once, and every coordinator passes it on once (M7-F03)", () => {
    const count = (text: string, part: string) => text.split(part).length - 1;
    const profile = { name: "Probe", role: "bot" as const, folder: "/fixture", memoryPath: ".bot/memory.md", job: null };
    for (const [engine, text] of [["claude", CLAUDE_WORKER_POLICY], ["agy", composeAgyWorkerStandalone({ cwd: "/fixture" })], ["codex", codexWorkerInstructions(profile, "en")]] as const) {
      expect(count(text, WORKER_REPORT_BLOCK_RULE), engine).toBe(1);
    }
    expect(WORKER_REPORT_BLOCK_RULE).toContain("Files touched (full paths), one line each on why, and where the next reader should start.");
    for (const engine of ["claude", "codex", "agy"] as const) for (const role of ["manager", "bot"] as const) {
      const p = { ...profile, role };
      expect(desktopPrompts(botPrompts({ profile: p, engine, heads: null, language: "en" }), p, engine, true).system, `${engine}/${role}`).toContain("Files touched");
    }
    // the reviewer still reads the diff; the block is passed on unchanged
    expect(FILES_TOUCHED_HANDOFF_RULE).toContain("unchanged");
    expect(FILES_TOUCHED_HANDOFF_RULE).toContain("still reads the diff itself");
    // workers get the block rule, not the coordinator sentence
    for (const text of [CLAUDE_WORKER_POLICY, composeAgyWorkerStandalone({ cwd: "/fixture" }), codexWorkerInstructions(profile, "en")]) expect(text).not.toContain(FILES_TOUCHED_HANDOFF_RULE);
  });

  it("gives agy both app-managed delegation and, in a multi-engine bot, the peer handoff protocol", () => {
    const profile = { name: "Probe", role: "bot" as const, folder: "/fixture", memoryPath: ".bot/memory.md", job: null };
    const heads = { engines: ["claude", "codex", "agy"] as const, handoffs: true, limits: { discussion: 2, review: 3, handoffs: 7 } };
    const multi = botPrompts({ profile, engine: "agy", heads: { ...heads, engines: [...heads.engines] } });
    expect(multi.system).toContain("app_task_checkpoint");
    expect(multi.system).toContain("coordinator");
    expect(multi.system).toContain("<handoff to=");
    expect(multi.system).toContain("7 hand-offs, 3 of them reviews and 2 discussion rounds");
    expect(multi.system).not.toContain("peer handoff tags are unavailable");
    expect(multi.headsRule).toContain("<handoff to=");
    const single = botPrompts({ profile, engine: "agy" });
    expect(single.system).toContain("app_task_checkpoint");
    expect(single.system).not.toContain("<handoff to=");
    expect(single.headsRule).toBe("");
  });

  it("tells an agy main bot about <new-bot> and <new-project> (the app does them), and no head about tags the app refuses it", () => {
    for (const role of ["main", "manager", "bot"] as const) {
      const { system } = botPrompts({ profile: { name: "Probe", role, folder: "/fixture", memoryPath: ".bot/memory.md", job: role === "bot" ? "Read news" : null }, engine: "agy" });
      expect(system.includes("<new-project folder="), role).toBe(role === "main");
      expect(system.includes("<new-bot name="), role).toBe(role === "main");
      expect(system, role).not.toMatch(/<(component|plugin)[ >]/);
    }
  });

  it("tells every engine to respect the primary, peer scope, decisions and handoff budget", () => {
    for (const engine of ["claude", "codex", "agy"] as const) {
      const rule = headsRule({engines:["claude","codex","agy"],handoffs:true,limits:{discussion:1,review:4,handoffs:9}},engine);
      expect(rule).toContain("one primary recipient");
      expect(rule).toContain("authorized phase, exact scope");
      expect(rule).toContain("Never delegate a denied action");
      expect(rule).toContain('decision="QUESTION-MESSAGE-UUID"');
      expect(rule).toContain("9 hand-offs, 4 of them reviews and 1 discussion rounds");
      expect(rule).not.toContain("Each user message reaches both");
      expect(headsRule({handoffs:false,limits:DEFAULT_HEADS.limits},engine)).not.toContain('<handoff to=');
    }
  });

  it("routes an explicit request for a peer engine through the handoff tag, not a subagent or CLI", () => {
    const profile = { name: "Probe", role: "bot" as const, folder: "/fixture", memoryPath: ".bot/memory.md", job: null };
    const heads = { engines: ["claude", "agy"] as ("claude" | "agy")[], handoffs: true, limits: DEFAULT_HEADS.limits };
    const system = botPrompts({ profile, engine: "claude", heads }).system;
    expect(system).toContain('<handoff to="agy" kind="task">');
    expect(system).toContain('When the user asks you to call, use or ask Antigravity, end your reply with <handoff to="agy"');
    expect(system).toContain("never emulate it with a subagent, the Agent tool or a local CLI");
    expect(system).toContain("this overrides the default of using subagents");
    const codex = headsRule({ ...heads, engines: ["claude", "codex", "agy"] }, "claude");
    expect(codex).toContain('<handoff to="codex"');
    expect(codex).toContain('<handoff to="agy"');
    expect(headsRule({ ...heads, handoffs: false }, "claude")).not.toContain("never emulate");
  });

  it("keeps the app's leads and notes", () => {
    expect(WAKE_LEAD).toBe(golden.notes.wakeLead);
    expect(TIDY_LEAD).toBe(golden.notes.tidyLead);
    expect(RELAY_PREFIX).toBe(golden.notes.relayPrefix);
    expect(PAUSE_NOTE).toBe(golden.notes.pauseNote);
  });

  it("reads a plain OK as Swift does", () => {
    for (const ok of ["OK", " ok. ", "OK!", "", "…"]) expect(isPlainOK(ok), ok).toBe(true);
    for (const no of ["OK, and I also", "Done", "O K"]) expect(isPlainOK(no), no).toBe(false);
  });
});

describe("briefing: the wake-up's recent lines, the archive, reactions", () => {
  const briefing = golden.briefing;
  const records: ChatRecord[] = briefing.messages.map((row: any) => ({ ...row }));
  const archive = join(briefing.home, "archive");
  // Swift ran with TZ=UTC in locale en_GB with region Taiwan (day/month order, a 12-hour clock
  // without am/pm); the stamp follows the locale, so the check names it.
  const clock = { timeZone: golden.timeZone === "GMT" ? "UTC" : golden.timeZone, locale: "en-GB", hour12: true };

  it("lists the last lines as the Swift wake-up does", () => {
    expect(recentChat(records, { archive, leavingOut: records.at(-1)!.id, ...clock })).toBe(briefing.recentLeavingOutLast);
    expect(recentChat(records, { archive, ...clock })).toBe(briefing.recentAll);
    expect(recentChat([], { archive })).toBe("");
  });

  it("writes archive entries as the Swift app does", () => {
    expect(records.map((record) => archiveEntry(record, { timeZone: clock.timeZone }))).toEqual(briefing.archiveEntries);
  });

  it("introduces reactions, then sends only what changed", () => {
    const current = records.at(-1)!.id;
    expect(reactionIntro(records, current)).toBe(briefing.reactionIntro);
    const empty = seenReactions(records);
    for (const key of Object.keys(empty)) empty[key] = [];
    expect(reactionUpdate(records, empty, current)).toBe(briefing.reactionUpdate);
  });

  it("asks once for a finished subagent's report as the Swift app does", () => {
    expect(reportNote([{ description: "Research the API", status: "completed" }, { description: "Check tests", status: "failed" }])).toBe(golden.notes.reportNote);
  });
});

// Prompt audit 2026-11-18 (items 3-7, approved by the user): text that promised what the engine cannot do.
describe("prompts say what each engine can really do", () => {
  const base = { memoryPath: ".bot/memory.md", job: null, instructions: null };
  const main = { name: "Main", role: "main" as const, folder: "/m", ...base, memoryPath: "memory.md" };
  const MAINTAINER_ID = "DEC0DE00-0000-4000-8000-00000000DEC0";

  it("#4: only the Codex main bot is told to delegate project memory reads and inbox appends (no local file tools)", () => {
    expect(botPrompts({ profile: main, engine: "codex", language: "en" }).system).toContain("You have no local file tools: delegate reading project memory files and appending to inbox files");
    expect(botPrompts({ profile: main, engine: "claude", language: "en" }).system).not.toContain("You have no local file tools");
    expect(botPrompts({ profile: { ...main, role: "manager" }, engine: "codex", language: "en" }).system).not.toContain("delegate reading project memory files");
  });

  it("#6: the Codex tidy and switch turns go receipt, end, report, checkpoint, OK", () => {
    const { tidy, handoff } = botPrompts({ profile: { ...main, role: "manager" }, engine: "codex", language: "en" });
    for (const text of [tidy, handoff]) {
      const order = ["acceptance receipt", "END YOUR CURRENT TURN", "app_task_result arrives", "app_task_checkpoint", "reply only OK"].map((part) => text.indexOf(part));
      expect(order.every((at) => at >= 0), text).toBe(true);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(text).not.toContain("confirms the update completed, reply only OK");
    }
  });

  it("#7: an allowed call is re-run by its owner, and a refusal ends it", () => {
    for (const engine of ["claude", "codex"] as const) {
      const system = botPrompts({ profile: { ...main, role: "manager" }, engine, language: "en" }).system;
      expect(system).toContain("run your own call again exactly, or tell the worker whose call it was to run it again");
      expect(system).toContain("if it is refused again or not allowed, do not retry: carry on without it");
      expect(system).not.toContain("arrives, run it again exactly as it was;");
    }
  });

  it("#5: Maintainer's component editor is started and followed up the way its transport does it (v2)", () => {
    const profile = { id: MAINTAINER_ID, name: "Maintainer", role: "manager" as const, folder: "/lib", ...base, instructions: null };
    const facts = { checkCommand: "check", shotCommand: "shot", siteToolsFolder: "/tmp/site-tools" };
    const system = (engine: "claude" | "codex" | "agy", workers: boolean) => desktopPrompts(botPrompts({ profile, engine, language: "en" }), profile, engine, workers, CORE_SLOT_ENTRIES, DEFAULT_ORCHESTRATION_RULES, facts).system;
    const codex = system("codex", true);
    expect(codex).toContain('role="component-editor"');
    expect(codex).toContain("app_send_message");
    expect(codex).toContain("shell, web search and native subagents are off");
    const claude = system("claude", true);
    expect(claude).toContain('subagent_type="ccb-core:component-editor"');
    expect(claude).toContain("app_send_message");
    expect(claude).not.toContain("shell, web search and native subagents are off");
    const native = system("claude", false);
    expect(native).toContain("Agent tool");
    expect(native).toContain("ccb-core:component-editor");
    expect(native).not.toContain("app_handoff");
    const other = { ...profile, id: "other-id" };
    expect(desktopPrompts(botPrompts({ profile: other, engine: "codex", language: "en" }), other, "codex", true).system).not.toContain('role="component-editor"');
  });
});
