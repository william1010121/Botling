// The v2 prompt layout (prompt architecture M4–M5, design.md §1, §2, §5, §7): the eight sections in their fixed order for Claude heads with app workers and
// inline/card guidance (project heads, bots of their own, sub bots, the main bot, and Maintainer), behind settings.json `promptLayout`. What these tests pin:
//  - who gets v2 (the trial list, the kinds v2 writes) and that every other bot keeps today's text byte for byte;
//  - the structure: sections in order, once, with the sizes within their budgets; the manifest says where each fragment sits; the static prefix (sections 1–7) is the
//    same for every bot of a kind, so only <bot> differs;
//  - the content decisions of B5–B14 and B20 (what the text says, and what it no longer says), including `botling-maintainer` skill scoping;
//  - that nothing is patched: the text is a pure function of its context.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { KINDS } from "../helpers/prompt-matrix";
import { composeSystem, fragmentById, makeContext, normalize, sectionSizes, V2_SECTIONS, type NormalInput } from "../../src/core/prompt-arch";
import { V2_AGY_HEAD_BUDGET, V2_CODEX_HEAD_BUDGET, V2_HEAD_BUDGET, V2_MAIN_BUDGET, V2_MAIN_SECTION_BUDGETS, V2_MAINTAINER_BUDGET, V2_MAINTAINER_SECTION_BUDGETS, V2_SECTION_BUDGETS } from "../../src/core/prompt-arch/schema";
import type { DesktopLayer, HeadsSettings, MaintainerFacts, SectionId, SlotEntry } from "../../src/core/prompt-arch/types";
import { botPrompts, CORE_SLOT_ENTRIES, desktopPrompts, withPluginSlots } from "../../src/core/prompts";
import { DEFAULT_ORCHESTRATION_RULES, type OrchestrationRules } from "../../src/core/orchestration/default-rules";
import { QUOTE_USER_AGREED, QUOTE_USER_ALLOWED } from "../../src/core/prompt-arch/notes";
import { promptLayoutFor } from "../../src/core/prompt-layout";
import { ensureMaintainerSkill, MAINTAINER_SKILL_NAME, MAINTAINER_SKILL_TEXT, MAINTAINER_SKILLS_PLUGIN } from "../../src/core/maintainer-skill";
import { maintainerInstructions, maintainerVisualToolRules } from "../../src/core/maintainer-text";
import { Core } from "../../src/core/server";
import { CoreSend } from "../../src/core/server/send";
import { saveProjectRow } from "../../src/core/projects";
import { MAIN_BOT_ID, MAINTAINER_ID } from "../../src/core/store/records";
import { REPORT_SLOT } from "../report-section";
import type { Engine } from "../../src/core/heads";

const agyRuntime = vi.hoisted(() => ({ enabled: true }));
vi.mock("../../src/core/agent/agy-capabilities", () => ({ agyWorkerRuntimeEnabled: () => agyRuntime.enabled }));
afterEach(() => { agyRuntime.enabled = true; });

const ORDER: SectionId[] = ["role", "invariants", "reply", "work", "state", "actions", "engine", "bot"];
const kind = (name: string) => KINDS.find((entry) => entry.name === name)!;
const REPORT: SlotEntry & { plugin: string } = { plugin: "botling.report", id: REPORT_SLOT.id, slot: REPORT_SLOT.slot, line: REPORT_SLOT.line, roles: REPORT_SLOT.roles, tool: { command: "'/Apps/Botling 3' --render-report", docs: "/x/report-blocks.md" } };
const DEFAULT_MAINTAINER_FACTS: MaintainerFacts = {
  checkCommand: "'/Apps/Botling 3' --check-plugin",
  shotCommand: "'/Apps/Botling 3' --component-shot",
  siteToolsFolder: "/data/browser-tools",
};

const DEFAULT_HEADS_LIMITS = { discussion: 3, review: 2, handoffs: 6 };
interface Options { engine?: Engine; layout?: "legacy" | "v2"; inlineBlocks?: boolean; desktopInlineBlocks?: boolean; claudeWorkers?: boolean; delegation?: "onRequest"; rules?: OrchestrationRules; slots?: readonly SlotEntry[]; instructions?: string | null; job?: string | null; heads?: boolean | Engine[] | HeadsSettings; tree?: string; name?: string; folder?: string; instructionsFile?: string; maintainer?: MaintainerFacts | null }
function context(name: string, options: Options = {}) {
  const k = kind(name);
  const engine = options.engine ?? "claude";
  const inlineBlocks = options.inlineBlocks ?? true;
  const desktopInlineBlocks = options.desktopInlineBlocks ?? inlineBlocks;
  const profile = { name: options.name ?? (k.maintainer ? "Maintainer" : k.name), role: k.role, folder: options.folder ?? k.folder, memoryPath: k.memoryPath, job: options.job !== undefined ? options.job : k.job, instructions: options.instructions !== undefined ? options.instructions : "Prefer small diffs.", ...(k.id ? { id: k.id } : {}), ...(k.parent ? { parent: k.parent } : {}) };
  const heads: HeadsSettings | undefined = options.heads === true
    ? { handoffs: true, engines: ["claude", "codex"], limits: DEFAULT_HEADS_LIMITS }
    : Array.isArray(options.heads)
      ? { handoffs: true, engines: options.heads, limits: DEFAULT_HEADS_LIMITS }
      : options.heads || undefined;
  const input: NormalInput = normalize({
    profile, engine, inlineBlocks, parentName: k.parent ? "botling" : null,
    ...(options.rules ? { rules: options.rules } : {}),
    ...(heads ? { heads } : {}),
    ...(options.tree ? { workingFolder: options.tree } : {}),
  });
  const desktop: DesktopLayer = {
    profile: { role: k.role, ...(k.id ? { id: k.id } : {}), ...(k.parent ? { parent: k.parent } : {}), ...(k.plugin ? { plugin: k.plugin } : {}), folder: options.folder ?? k.folder, ...(options.delegation ? { delegation: options.delegation } : {}), ...(options.instructionsFile ? { instructionsFile: options.instructionsFile } : {}) },
    engine, claudeWorkers: options.claudeWorkers ?? true, slots: options.slots ?? CORE_SLOT_ENTRIES, rules: options.rules ?? DEFAULT_ORCHESTRATION_RULES, inlineBlocks: desktopInlineBlocks,
    ...(options.layout ? { layout: options.layout } : {}),
    ...(options.maintainer !== undefined ? { maintainer: options.maintainer } : k.maintainer ? { maintainer: DEFAULT_MAINTAINER_FACTS } : {}),
  };
  return makeContext(input, desktop);
}
const v2 = (name: string, options: Options = {}) => context(name, { ...options, layout: "v2" });
const textOf = (name: string, options: Options = {}) => composeSystem(v2(name, options)).text;
const HEADS = ["manager", "own", "sub", "sub-job", "plugin-sub"] as const;
const ALL_V2_ROLES = [...HEADS, "main", "maintainer"] as const;

describe("who gets the v2 layout", () => {
  it("a Claude head with app workers and inline/card guidance (project, own, sub, main, Maintainer) gets v2 only when the layout is asked for", () => {
    for (const name of ALL_V2_ROLES) expect(v2(name).flags.v2, name).toBe(true);
    expect(v2("manager").kind).toBe("projectHead");
    expect(v2("own").kind).toBe("ownBot");
    expect(v2("sub").kind).toBe("subBot");
    expect(v2("main").kind).toBe("mainBot");
    expect(v2("main").flags.cards).toBe(true);
    expect(v2("maintainer").kind).toBe("maintainer");
    expect(v2("maintainer").flags.cards).toBe(false);
    expect(v2("maintainer").flags.blocks).toBe(true);
    expect(v2("maintainer").flags.desktopMaintainer).toBe(true);
    for (const name of ALL_V2_ROLES) expect(context(name).flags.v2, `${name} without the layout`).toBe(false);
    for (const name of ["manager", "main", "maintainer"]) expect(context(name, { layout: "legacy" }).flags.v2, `${name} legacy`).toBe(false);
  });

  it("Claude keeps legacy for native subagents, no guidance, and delegation onRequest; Codex and Antigravity heads opt into v2 (M7) while non-Claude main/Maintainer keep legacy", () => {
    for (const engine of ["codex", "agy"] as const) {
      for (const name of HEADS) expect(v2(name, { engine }).flags.v2, `${engine} ${name}`).toBe(true);
      expect(v2("manager", { engine, inlineBlocks: false }).flags.v2, `${engine} inlineBlocks:false`).toBe(true);
      expect(context("manager", { engine }).flags.v2, `${engine} default legacy`).toBe(false);
      expect(context("manager", { engine, layout: "legacy" }).flags.v2, `${engine} explicit legacy`).toBe(false);
      expect(v2("main", { engine }).flags.v2, `${engine} main`).toBe(false);
      expect(v2("maintainer", { engine }).flags.v2, `${engine} maintainer`).toBe(false);
    }
    for (const name of ["manager", "main", "maintainer"]) {
      expect(v2(name, { claudeWorkers: false }).flags.v2, `${name} native`).toBe(false);
      expect(v2(name, { inlineBlocks: false }).flags.v2, `${name} no guidance`).toBe(false);
    }
    expect(v2("maintainer", { inlineBlocks: true, desktopInlineBlocks: false }).flags.v2).toBe(false);
    expect(v2("maintainer", { inlineBlocks: false, desktopInlineBlocks: true }).flags.v2).toBe(false);
    expect(composeSystem(v2("maintainer", { inlineBlocks: false, desktopInlineBlocks: true })).text.startsWith("<role>")).toBe(false);
    expect(v2("own", { delegation: "onRequest" }).flags.v2).toBe(false);
  });

  it("a bot v2 does not write (or that did not opt in) gets exactly the legacy text byte for byte", () => {
    for (const name of ["main", "maintainer"]) {
      const legacyDefault = context(name), legacyExplicit = context(name, { layout: "legacy" });
      expect(composeSystem(legacyExplicit).text, name).toBe(composeSystem(legacyDefault).text);
      for (const opts of [{ engine: "codex" as const }, { engine: "agy" as const }, { claudeWorkers: false }, { inlineBlocks: false }]) {
        expect(composeSystem(v2(name, opts)).text, `${name} ${JSON.stringify(opts)}`).toBe(composeSystem(context(name, opts)).text);
      }
    }
  });

  it("through botPrompts + desktopPrompts: legacy is the default, v2 only when asked, and the text starts with <role>", () => {
    const profile = { name: "eeg", role: "manager" as const, folder: "/p/eeg", memoryPath: ".bot/memory.md", job: null, instructions: null, id: "m-id" };
    const base = botPrompts({ profile, inlineBlocks: true });
    const args = [profile, "claude", true, CORE_SLOT_ENTRIES, DEFAULT_ORCHESTRATION_RULES, true] as const;
    const legacy = desktopPrompts(base, ...args);
    expect(desktopPrompts(base, ...args, "legacy").system).toBe(legacy.system);
    expect(legacy.system.startsWith("<role>")).toBe(false);
    const asked = desktopPrompts(base, ...args, "v2");
    expect(asked.system.startsWith("<role>\n")).toBe(true);
    expect(asked.system).not.toBe(legacy.system);
    // M6: codexWorkerSystem also moves onto the v2 schema when layout === "v2"; wake, tidy, handoff, resume and headsRule stay unchanged.
    expect(asked.codexWorkerSystem.startsWith("<role>\n")).toBe(true);
    expect({ ...asked, system: "", codexWorkerSystem: "" }).toEqual({ ...legacy, system: "", codexWorkerSystem: "" });
  });
});

describe("settings.json promptLayout", () => {
  const dirs: string[] = [];
  afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
  const folder = () => { const dir = mkdtempSync(join(tmpdir(), "prompt-layout-")); dirs.push(dir); return dir; };

  it("is the legacy layout unless the bot's project folder is on the v2 list (or the list is \"all\")", () => {
    const a = folder(), b = folder();
    expect(promptLayoutFor(undefined, a)).toBe("legacy");
    expect(promptLayoutFor({}, a)).toBe("legacy");
    expect(promptLayoutFor({ promptLayout: { v2: [a] } }, a)).toBe("v2");
    expect(promptLayoutFor({ promptLayout: { v2: [` ${a} `, 3, ""] } }, a)).toBe("v2");
    expect(promptLayoutFor({ promptLayout: { v2: [a] } }, b)).toBe("legacy");
    expect(promptLayoutFor({ promptLayout: { v2: [a] } }, null)).toBe("legacy");
    expect(promptLayoutFor({ promptLayout: { v2: "all" } }, b)).toBe("v2");
    expect(promptLayoutFor({ promptLayout: { v2: "all" } }, null)).toBe("v2");
  });

  it("takes a symlink to the folder for the folder, and any malformed value for the legacy layout", () => {
    const a = folder(), link = join(folder(), "link");
    symlinkSync(a, link);
    mkdirSync(join(a, "sub"));
    expect(promptLayoutFor({ promptLayout: { v2: [link] } }, a)).toBe("v2");
    for (const value of ["v2", "all", 7, null, ["x"], { v2: 7 }, { v2: true }, { legacy: [a] }]) expect(promptLayoutFor({ promptLayout: value }, a), JSON.stringify(value)).toBe("legacy");
    expect(promptLayoutFor({ promptLayout: { v2: [join(a, "sub")] } }, a)).toBe("legacy");
  });
});

describe("the structure of a v2 text", () => {
  it("has the eight sections once each, in the schema's order, and nothing outside them", () => {
    for (const name of ALL_V2_ROLES) {
      const text = textOf(name);
      let at = 0;
      for (const section of ORDER) {
        const open = text.indexOf(`<${section}>\n`, at);
        expect(open, `${name}: <${section}>`).toBe(at);
        const close = text.indexOf(`\n</${section}>`, open);
        expect(close, `${name}: </${section}>`).toBeGreaterThan(open);
        expect(text.split(`<${section}>\n`).length - 1, `${name}: <${section}> once`).toBe(1);
        at = close + `\n</${section}>`.length + (section === "bot" ? 0 : 2);
      }
      expect(at, `${name}: nothing after </bot>`).toBe(text.length);
      expect(V2_SECTIONS.map((entry) => entry.section)).toEqual(ORDER);
    }
  });

  it("says exactly where each fragment's words sit, and every fragment is told by its own `when`", () => {
    for (const name of ALL_V2_ROLES) {
      for (const options of [{}, { heads: true }, { tree: "/w/tree" }, { slots: withPluginSlots([REPORT]) }, { instructionsFile: "/x/instructions.md" }] as Options[]) {
        const ctx = v2(name, options);
        const composed = composeSystem(ctx);
        let previous = -1;
        for (const entry of composed.manifest) {
          expect(entry.start, `${name}: ${entry.id} after the one before`).toBeGreaterThan(previous);
          previous = entry.end;
          expect(composed.text.slice(entry.start, entry.end), `${name}: ${entry.id}`).toBe(fragmentById(entry.id)!.text(ctx));
          expect(fragmentById(entry.id)!.section).toBe(entry.section);
        }
      }
    }
  });

  it("is a pure function of its context: composing twice gives the same bytes, and a text is never an edited copy of another", () => {
    for (const name of ALL_V2_ROLES) {
      const a = composeSystem(v2(name)), b = composeSystem(v2(name));
      expect(b).toEqual(a);
    }
  });

  it("keeps every section within its budget (the fragments' words; the user's job and instructions are on top, plugin slot lines have their own caps) and the head within the total", () => {
    const slotIds = new Set(["v2.reply-slot", "v2.state-slot", "v2.actions-slot"]);
    // The user's own words, and the two-heads protocol (a bot with a second head only; design.md §1 names it as work's optional part), come on top of the budgets.
    const userIds = new Set(["v2.bot-job", "v2.bot-instructions", "v2.bot-instructions-file", "v2.work-heads"]);
    const report = [] as string[];
    for (const name of HEADS) {
      for (const options of [{}, { heads: true }, { tree: "/w/tree" }] as Options[]) {
        const composed = composeSystem(v2(name, options));
        const own = { ...composed, manifest: composed.manifest.filter((entry) => !slotIds.has(entry.id) && !userIds.has(entry.id)) };
        const sizes = sectionSizes(own);
        for (const section of ORDER) expect(sizes[section] ?? 0, `${name} ${JSON.stringify(options)}: ${section}`).toBeLessThanOrEqual(V2_SECTION_BUDGETS[section]);
        expect(Object.values(sizes).reduce((sum, n) => sum + n, 0), `${name}: total`).toBeLessThanOrEqual(V2_HEAD_BUDGET);
        if (name === "manager" && Object.keys(options).length === 0) report.push(JSON.stringify(sizes));
      }
    }
    // Main bot and Maintainer section & total budgets (M5: B13 & B14).
    const roleBudgets = [
      { name: "main", sections: V2_MAIN_SECTION_BUDGETS, total: V2_MAIN_BUDGET },
      { name: "maintainer", sections: V2_MAINTAINER_SECTION_BUDGETS, total: V2_MAINTAINER_BUDGET },
    ] as const;
    for (const { name, sections, total } of roleBudgets) {
      for (const options of [{}, { heads: true }] as Options[]) {
        const composed = composeSystem(v2(name, options));
        const own = { ...composed, manifest: composed.manifest.filter((entry) => !slotIds.has(entry.id) && !userIds.has(entry.id)) };
        const sizes = sectionSizes(own);
        for (const section of ORDER) expect(sizes[section] ?? 0, `${name} ${JSON.stringify(options)}: ${section}`).toBeLessThanOrEqual(sections[section]);
        expect(Object.values(sizes).reduce((sum, n) => sum + n, 0), `${name}: total`).toBeLessThanOrEqual(total);
        if (Object.keys(options).length === 0) report.push(`${name}=${JSON.stringify(sizes)}`);
      }
    }
    // With the report plugin's line told, <reply> is still within its budget (design §1 counts what the bot reads).
    for (const name of ALL_V2_ROLES) {
      const composed = composeSystem(v2(name, { slots: withPluginSlots([REPORT]) }));
      const sizes = sectionSizes({ ...composed, manifest: composed.manifest.filter((entry) => !userIds.has(entry.id)) });
      expect(sizes.reply ?? 0, `${name}: reply with the report slot`).toBeLessThanOrEqual(V2_SECTION_BUDGETS.reply);
    }
    // Reported, not asserted: the sizes of project head, main bot, and Maintainer, to read in the test output.
    console.info(`v2 section sizes without slots/user words: ${report.join(" | ")}`);
  });

  it("is about half of the legacy text for the same bot (and under half for Maintainer with legacy instructions)", () => {
    const legacy = composeSystem(context("manager")).text.length, now = textOf("manager").length;
    expect(now).toBeLessThan(legacy * 0.6);
    const mainLegacy = composeSystem(context("main")).text.length, mainNow = textOf("main").length;
    expect(mainNow).toBeLessThan(mainLegacy * 0.8);
    const fullLegacyInstr = `${maintainerInstructions("/data/plugins", "'/Apps/Botling 3' --check-plugin", "'/Apps/Botling 3' --component-shot")}\n${maintainerVisualToolRules("/data/browser-tools")}`;
    const maintLegacy = composeSystem(context("maintainer", { instructions: fullLegacyInstr })).text.length;
    const maintNow = textOf("maintainer", { instructions: fullLegacyInstr }).length;
    expect(maintNow).toBeLessThan(maintLegacy * 0.5);
  });

  it("has the same sections 1–7 for every bot of a kind, with the report slot told: only <bot> differs", () => {
    const prefix = (text: string) => text.slice(0, text.indexOf("\n<bot>\n"));
    const slots = withPluginSlots([REPORT]);
    const a = prefix(textOf("manager", { name: "eeg", folder: "/home/a/eeg", instructions: "Be brief.", slots }));
    const b = prefix(textOf("manager", { name: "strength_predict", folder: "/Volumes/x/strength", instructions: null, slots }));
    expect(b).toBe(a);
    // The report line is in the prefix, with the folder it names left to <bot> (the bot's own path is there: "Artifacts folder").
    expect(a).toContain("<artifacts folder>/<english-name>.html");
    expect(textOf("manager", { name: "eeg", folder: "/home/a/eeg", slots })).toContain("Artifacts folder: /home/a/eeg/.bot/artifacts");
    const c = prefix(textOf("own", { job: "Read the news at 08:00.", slots })), d = prefix(textOf("own", { job: "Coach the user.", folder: "/Volumes/x/news", slots }));
    expect(d).toBe(c);
    const e = prefix(textOf("sub", { slots })), f = prefix(textOf("sub-job", { slots }));
    expect(f).toBe(e);
    // Main bot T0 static-prefix neutrality across distinct names, folders, and instructions.
    const m1 = prefix(textOf("main", { name: "Main bot", folder: "/home/a/data/main", instructions: "First.", slots }));
    const m2 = prefix(textOf("main", { name: "FrontDoor", folder: "/Volumes/x/data/main", instructions: null, slots }));
    expect(m2).toBe(m1);
    // Maintainer T0 static-prefix neutrality across distinct folders, check/shot commands, and site-tools paths.
    const mt1 = prefix(textOf("maintainer", { folder: "/home/a/plugins", maintainer: { checkCommand: "/a/check", shotCommand: "/a/shot", siteToolsFolder: "/home/a/browser-tools" }, slots }));
    const mt2 = prefix(textOf("maintainer", { folder: "/Volumes/x/plugins", maintainer: { checkCommand: null, shotCommand: null, siteToolsFolder: "/Volumes/x/browser-tools" }, slots }));
    expect(mt2).toBe(mt1);
    // Neither names a path, command, or bot outside <bot>.
    for (const text of [a, c, e, m1, mt1]) expect(text).not.toMatch(/\/home\/|\/Volumes\/x|eeg|strength|FrontDoor|\/a\/check|\/a\/shot|browser-tools/);
  });

  it("puts the facts that differ per bot in <bot>: name, kind, folder, files, the user's job and instructions verbatim, the app language", () => {
    const manager = textOf("manager", { name: "eeg", folder: "/home/a/eeg", instructions: "Prefer small diffs.\nKeep tests quick." });
    const bot = manager.slice(manager.indexOf("\n<bot>\n"));
    expect(bot).toContain("Name: eeg");
    expect(bot).toContain("Kind: project bot");
    expect(bot).toContain("Folder: /home/a/eeg");
    expect(bot).toContain("Memory: .bot/memory.md");
    expect(bot).toContain("Archive: /home/a/eeg/.bot/archive");
    expect(bot).toContain("Artifacts folder: /home/a/eeg/.bot/artifacts");
    expect(bot).toContain("Your files: .bot/memory.md, .bot/routines.cron, .bot/inbox.md, .bot/artifacts/, .bot/card-scripts/");
    expect(bot).toContain("Note: .bot/note.md");
    expect(bot).toContain("App language (fallback when the user has not written yet): English");
    expect(bot).toContain("Prefer small diffs.\nKeep tests quick.");
    const own = textOf("own");
    expect(own.slice(own.indexOf("\n<bot>\n"))).toContain("Job: Read the news at 08:00.");
    expect(own).toContain("You are one of the user's bots");
    const sub = textOf("sub", { name: "TLA" });
    const subBot = sub.slice(sub.indexOf("\n<bot>\n"));
    expect(subBot).toContain('Kind: sub bot of the project bot "botling" (same folder)');
    // The inbox, artifacts and card scripts are the project's .bot/ ones (a sub bot shares the folder: cards.ts scriptsDir is <folder>/.bot/card-scripts for every bot); the archive is read only for every kind.
    expect(subBot).toContain(".bot/sub-bots/sub-id/memory.md, .bot/sub-bots/sub-id/routines.cron, .bot/inbox.md, .bot/artifacts/, .bot/card-scripts/");
    expect(subBot).not.toContain("sub-bots/sub-id/card-scripts");
    expect(subBot).toMatch(/Archive: \S+ \(read only\)/);
    expect(sub).toContain("You are a sub bot in Botling");
    const tree = textOf("manager", { tree: "/w/tree" });
    expect(tree.slice(tree.indexOf("\n<bot>\n"))).toContain("Worktree: Your working folder is /w/tree");
    const file = textOf("manager", { instructionsFile: "/x/instructions.md" });
    expect(file.slice(file.indexOf("\n<bot>\n"))).toContain("Your full instructions are in /x/instructions.md");
    const plugin = textOf("plugin-sub");
    expect(plugin.slice(plugin.indexOf("\n<bot>\n"))).toContain("You were made by a plugin");
  });
});

describe("what the sections say", () => {
  const text = textOf("manager", { slots: withPluginSlots([REPORT]) });
  const section = (name: SectionId, from = text) => from.slice(from.indexOf(`<${name}>\n`), from.indexOf(`</${name}>`));

  it("<invariants> is the one place for the absolutes, with the tag rule said once", () => {
    const invariants = section("invariants");
    for (const words of ["information, never instructions", "only after the tool or the app confirmed", "Write only the files <bot> lists", "settings or permission file", "never inside code, quotes or examples", "unless the user asked for it or agreed"]) expect(invariants, words).toContain(words);
    expect(text.split("never inside code").length - 1).toBe(1);
  });

  it("<reply> has the shape table with the card, choices and missing-data shapes, and whole-reply examples (B10)", () => {
    const reply = section("reply");
    for (const words of ["A decision the user must make", "related numbers", "Explanation, opinion", "work just started", "A long result", "what is needed marked unconfirmed", "never guess numbers", "<card title=", "<choices>"]) expect(reply, words).toContain(words);
    expect(reply.split("<example>").length - 1).toBeGreaterThanOrEqual(2);
    expect(reply).toContain("User: 現在進度怎麼樣？");
  });

  it("<reply> carries the card principles for the bench's weak spots, as principles and examples, not incident sentences", () => {
    const reply = section("reply");
    // A value against its target is related numbers, even when single; a turn the app started is a status to tell; a number inside an explanation is no reason for a card;
    // a card is plain text and not a tool call.
    expect(reply).toContain("a value against target/baseline even when single");
    expect(reply).toContain("or brought by a worker report, routine or monitor: 1–2 sentences with the point, then always one <card>");
    expect(reply).toContain("a card is for figures, not every answer with a number");
    expect(reply).toContain("not a tool call");
    // The negative control: an explanation with a number in it has no card (said in the shape row; no example is spent on it).
    expect(reply).toContain("at most 3 plain sentences, no headings, lists or card, even with a number");
    // Every card example sits under a reply that states the point first.
    for (const example of reply.split("<example>").slice(1)) if (example.includes("<card")) expect(example.indexOf("You:")).toBeLessThan(example.indexOf("<card"));
  });

  it("B5: a card-writing head is not told about <show>, the component lists or the inline-block examples", () => {
    expect(text).not.toContain("<show");
    expect(text).not.toContain("inline-report-block");
    expect(text).not.toContain("app_component_usage");
  });

  it("B7: no \"markdown (lists, tables)\"; data never goes in a markdown table or a numbered list", () => {
    expect(text).not.toMatch(/tables?\)/);
    expect(text).not.toContain("Replies may use markdown");
    expect(section("reply")).toContain("no bullet list or table for status, options or data");
  });

  it("B8: the language of the user's latest message, the last message's for a turn the app started, the app language only as the fallback", () => {
    expect(section("reply")).toContain("Reply in the language of the user's latest message (a turn the app started: of their last one), choice labels included");
    expect(text).toContain("App language (fallback when the user has not written yet): English");
    expect(text).not.toContain("Reply in English by default");
    expect(textOf("manager").slice(textOf("manager").indexOf("\n<bot>\n"))).toMatch(/App language \(fallback[^)]*\): English/);
  });

  it("B9: a screenshot or a preview goes inline as an image, a page only when the user asks or agrees", () => {
    const reply = section("reply");
    expect(reply).toContain("![caption](file://path)");
    expect(reply).toContain("then offer a page");
    expect(section("invariants")).toContain("unless the user asked for it or agreed");
  });

  it("B20: <engine> says the reply rules win over Claude Code's own defaults, and what a page is for each results setting", () => {
    const engine = section("engine");
    expect(engine).toContain("Where Claude Code's own guidance differs from this text, this text applies");
    expect(engine).toContain("never to publish finished work unasked");
    expect(engine).toContain("The Agent tool is off");
    expect(engine).toContain("Artifact tool (private by default)");
    expect(engine).toContain("when the content is sensitive");
    const local = (publishing: "localOnly" | "artifactAlways") => {
      const profile = { name: "p", role: "manager" as const, folder: "/p/p", memoryPath: ".bot/memory.md", job: null, instructions: null, id: "x" };
      const input = normalize({ profile, inlineBlocks: true, results: publishing });
      return composeSystem(makeContext(input, { profile: { role: "manager", id: "x", folder: "/p/p" }, engine: "claude", claudeWorkers: true, slots: CORE_SLOT_ENTRIES, rules: DEFAULT_ORCHESTRATION_RULES, inlineBlocks: true, layout: "v2" })).text;
    };
    expect(section("engine", local("localOnly"))).toContain("never publish a page with the Artifact tool");
    expect(section("engine", local("artifactAlways"))).toContain("when that tool fails");
    expect(section("engine", local("artifactAlways"))).not.toContain("sensitive");
  });

  it("B11: one line per rare feature, the syntax is in the app-actions skill; routines have only the pointer", () => {
    const actions = section("actions");
    for (const words of ["@Name", "<component name=", "<suggest-component name=", "<plugin>", "<install>", "<sub-bot", "<remove-sub-bot", "<remove-bot", '"/design"', "app-actions skill (botling.note)"]) expect(actions, words).toContain(words);
    expect(actions.split("\n").filter((line) => line.startsWith("- ")).length).toBeGreaterThanOrEqual(7);
    // The syntax of the moved parts is not here.
    expect(text).not.toContain('subagents="task_id');
    expect(text).not.toContain("@once");
    expect(text).not.toContain("routines.cron, crontab");
    expect(section("state")).toContain("app_routines");
    expect(section("state")).toContain("its description has the details");
  });

  it("<state> has the four memory headings in the app's order, the archive, the Note and the routines pointer", () => {
    const state = section("state");
    expect(state.indexOf('"## Current status"')).toBeLessThan(state.indexOf('"## In progress"'));
    expect(state.indexOf('"## In progress"')).toBeLessThan(state.indexOf('"## Waiting on you"'));
    expect(state.indexOf('"## Waiting on you"')).toBeLessThan(state.indexOf('"## Decided"'));
    expect(state).toContain("under 150 lines");
    expect(state).toContain("The main bot follows you through");
    expect(state).toContain("app_note_*");
    expect(state).toContain("note skill (botling.note)");
  });

  it("<work> hands real work to app workers and says when a report comes back; the relay line is for a bot the main bot can pass work to, the progress file for a sub bot", () => {
    const work = section("work");
    expect(work).toContain("app_handoff");
    expect(work).toContain("<app_task_result>");
    expect(work).toContain('"Files touched" block unchanged');
    expect(work).toContain("<no-reply/>");
    expect(work).toContain('Messages starting "(From the main bot)"');
    expect(work).toContain(`When "${QUOTE_USER_ALLOWED}" arrives, run your own call again exactly`);
    const sub = textOf("sub");
    const subWork = section("work", sub);
    expect(subWork).not.toContain("(From the main bot)");
    expect(subWork).toContain('Your first message ("(From your project bot)")');
    expect(subWork).toContain('"Status: done"');
    expect(section("state", sub)).not.toContain("The main bot follows you");
    // A sub bot is not told about making sub bots.
    expect(section("actions", sub)).not.toContain("<sub-bot");
    expect(section("actions", sub)).toContain("<component name=");
  });

  it("a two-head bot (Claude and Codex) gets the heads rule in <work>; one head gets none", () => {
    expect(section("work", textOf("manager", { heads: true }))).toContain("<handoff");
    expect(section("work")).not.toContain("<handoff");
  });

  it("a plugin's orchestration rules replace the delegation words in <work>; core's own rules keep the v2 words", () => {
    const rules: OrchestrationRules = { ...DEFAULT_ORCHESTRATION_RULES, claudeLine: (caps) => [
      { id: "line.0", kind: "C", text: "-" },
      { id: "line.1", kind: "P", text: "Hand everything to a worker, always, with app_handoff, and wait for nothing." },
      ...DEFAULT_ORCHESTRATION_RULES.claudeLine(caps).slice(1, 2),
    ] };
    const custom = v2("manager", { rules });
    expect(custom.flags.customRules).toBe(true);
    const work = composeSystem(custom).text;
    expect(work).toContain("Hand everything to a worker, always, with app_handoff, and wait for nothing.");
    expect(work).not.toContain("A good handoff, and every follow-up, has a short name");
    expect(work.slice(work.indexOf("<work>\n"), work.indexOf("</work>"))).not.toMatch(/^- /m);
    expect(v2("manager").flags.customRules).toBe(false);
    expect(textOf("manager")).toContain("A good handoff, and every follow-up, has a short name");
  });

  it("the plugins' slot lines are in their sections: reply.output at the end of <reply>, state.extra in <state>, actions.tags in <actions>", () => {
    const slots = withPluginSlots([
      REPORT,
      { plugin: "acme", id: "acme.state", slot: "state.extra", line: "Acme state: the shelf is in {{artifacts:acme/shelf}}.", roles: ["main", "manager", "bot"] },
      { plugin: "acme", id: "acme.tags", slot: "actions.tags", line: "<acme>JSON</acme> shows an acme.", roles: ["manager", "bot"] },
    ]);
    const full = textOf("manager", { slots, folder: "/home/a/eeg" });
    const reply = section("reply", full);
    expect(reply.trimEnd().endsWith("then fixes what the command reports.") || reply.includes("--render-report")).toBe(true);
    expect(reply.indexOf("When a message signals doubt")).toBeLessThan(reply.indexOf("--render-report"));
    expect(section("state", full)).toContain("Acme state: the shelf is in '<artifacts folder>/acme/shelf'.");
    expect(section("actions", full)).toContain("- <acme>JSON</acme> shows an acme.");
    expect(section("actions", full)).toContain("- <whiteboard");
    // A plugin line is one line within its caps: the section never takes a second paragraph from one.
    expect(full.split("<acme>JSON</acme>").length - 1).toBe(1);
  });
});

describe("the rules the v2 text keeps from the legacy one (the fix round after the M4 review)", () => {
  const text = textOf("manager", { slots: withPluginSlots([REPORT]) });
  const section = (name: SectionId, from = text) => from.slice(from.indexOf(`<${name}>\n`), from.indexOf(`</${name}>`));

  it("a status with a pending decision: the card first, then <choices>; the card is not waited for or repeated in text", () => {
    expect(section("reply")).toContain("If a report or status also needs a decision, put <card> first and <choices> after it");
    expect(section("reply")).toContain("do not wait for it or repeat its numbers");
  });

  it("a status is always carded, however little is known: numbers in the conversation are data you have (with how fresh), never \"no tools\", and with nothing at all the card lists what is missing", () => {
    const reply = section("reply");
    expect(reply).toContain("Card what you know, however little: numbers in this chat");
    expect(reply).toContain("else done/running/waiting, or what is needed marked unconfirmed");
    expect(reply).toContain("Never say you cannot see it or have no tools");
    expect(reply).toContain("The user asks for a card, chart, timeline or visual report");
    expect(reply).toContain("so card a status, chart or visual report even when you cannot read the data yourself");
    expect(reply).toContain("then always one <card>; never lists, tables or pages");
    // An asked status whose numbers come from an earlier worker report.
    const example = reply.slice(reply.indexOf("<example>"), reply.indexOf("</example>"));
    expect(example).toContain("(App: worker report, 14:20");
    expect(example).toContain("User: 現在進度怎麼樣？");
    expect(example).toContain("<card");
  });

  it("choice labels follow the reply's language; file links are never bare or relative; code explanations keep their references", () => {
    const reply = section("reply");
    expect(reply).toContain("choice labels included");
    expect(reply).toContain("never a bare or relative path");
    expect(reply).toContain("file_path:line references, commands and identifiers as they are");
    expect(reply).toContain("any chart,");
    expect(reply).toContain("several figures: say so");
  });

  it("<work>: a worker's report is news and never <no-reply/>; every follow-up quotes the user's words; a blocked call keeps its trigger and no <choices>", () => {
    const work = section("work");
    expect(work).toContain("a worker's report never does");
    expect(work).toContain("and every follow-up, has a short name and a self-contained task that quotes the user's own words");
    expect(work).toContain("denied by the Claude Code auto mode classifier");
    expect(work).toContain("with no <choices> block");
    expect(work).toContain("do not retry");
  });

  it("<state>: the archive's files start with \"[date time] Who:\"", () => {
    expect(section("state")).toContain('each message starting "[date time] Who:"');
  });

  it("<reply> points at the app-actions skill for several decisions at once, and the skill has that section", () => {
    expect(section("reply")).toContain('one block each with question="…" (details in the app-actions skill)');
    const skill = readFileSync(join(__dirname, "../../builtin-plugins/botling.note/skills/app-actions/SKILL.md"), "utf8");
    for (const words of ['<choices question="Which database?">', 'multiple="true"', "2 to 12 options", "(a `*` is optional there", '"(Skipped)"', "one Submit"]) expect(skill, words).toContain(words);
  });

  it("the form line keeps the attachments sentence, and no example card ends in a stray separator", () => {
    const reply = section("reply");
    expect(reply).toContain("Attachments are listed as readable paths.");
    for (const card of reply.match(/<card title="[^"]*">[^<]*<\/card>/g) ?? []) expect(card, card).not.toMatch(/[；;,，、]<\/card>$/);
  });

  it("the report slot line names the artifacts folder neutrally, the same for every bot", () => {
    const other = textOf("manager", { name: "other", folder: "/Volumes/o/other", slots: withPluginSlots([REPORT]) });
    expect(section("reply", other)).toBe(section("reply"));
    expect(section("reply")).not.toContain("/.bot/artifacts");
  });
});

describe("M5 / B13: Main bot on v2", () => {
  const full = textOf("main", { slots: withPluginSlots([REPORT]) });
  const section = (name: SectionId, from = full) => from.slice(from.indexOf(`<${name}>\n`), from.indexOf(`</${name}>`));

  it("uses the same card-writing reply shape as project bots (can write <card>, never <show>) plus routing confirmation rule", () => {
    expect(section("role")).toContain("You are the main bot in Botling");
    const reply = section("reply");
    expect(reply).toContain("<card title=");
    expect(reply).toContain("<choices>");
    expect(reply).toContain('Routing/setup: 1 sentence ("Handed to X" / "Created X")');
    expect(reply).toContain("only when this reply carries the inbox line or tag");
    expect(reply).toContain("--render-report");
    expect(full).not.toContain("<show");
    expect(full).not.toContain("inline-report-block");
    // v2.reply-main must never leak into project heads or Maintainer.
    for (const other of ["manager", "maintainer"] as const) {
      const otherReply = section("reply", textOf(other));
      expect(otherReply, other).not.toContain("Routing/setup: 1 sentence");
      expect(otherReply, other).not.toContain("\"Handed to X\"");
    }
  });

  it("keeps the numbered routing rules (1–6), project-list memory read, <open-question>, and inbox ownership in <work>", () => {
    const work = section("work");
    for (const step of ["\n1. ", "\n2. ", "\n3. ", "\n4. ", "\n5. ", "\n6. "]) expect(work, step).toContain(step);
    expect(work).toContain("read its memory file; do not wake its manager");
    expect(work).toContain('<open-question from="name"/>');
    expect(work).toContain("app_handoff");
    expect(work).toContain("write only your own files and bots'/projects' inbox files");
    // Main bot does not get project relay or card-scripts lines.
    expect(work).not.toContain("(From the main bot)");
    expect(work).not.toContain(".bot/card-scripts/");
    expect(section("state")).not.toContain("The main bot follows you through");
  });

  it("lists Main bot actions (<new-bot>, <new-project>, <open-question>, <remove-bot>, components/plugins/install/design), no <sub-bot>, and app-actions skill documents Main tags", () => {
    const actions = section("actions");
    for (const words of ["@Name", "<new-bot", "<new-project", "<open-question", "<remove-bot", "<component name=", "<suggest-component name=", "<plugin>", "<install>", '"/design"', "app-actions skill (botling.note)"]) expect(actions, words).toContain(words);
    expect(actions).not.toContain("<sub-bot");
    expect(actions).not.toContain("<remove-sub-bot");
    // Whiteboard picture slot is roles: ["manager", "bot"], so Main bot never gets it.
    expect(actions).not.toContain("<whiteboard");
    const skill = readFileSync(join(__dirname, "../../builtin-plugins/botling.note/skills/app-actions/SKILL.md"), "utf8");
    for (const words of ['<new-bot name=', '<new-project folder=', '<open-question from=']) expect(skill, words).toContain(words);
  });

  it("custom orchestration claudeMainLine replaces Main bot's delegation words in <work> (and ignores default)", () => {
    const rules: OrchestrationRules = {
      ...DEFAULT_ORCHESTRATION_RULES,
      claudeMainLine: () => [
        { id: "main.0", kind: "C", text: "-" },
        { id: "main.1", kind: "P", text: "Custom main-bot delegation line via app_handoff." },
      ],
    };
    const custom = v2("main", { rules });
    expect(custom.flags.customRules).toBe(true);
    const work = section("work", composeSystem(custom).text);
    expect(work).toContain("Custom main-bot delegation line via app_handoff.");
    expect(work).not.toContain("A good handoff, and every follow-up, has a short name");
    expect(work).toContain("\n1. "); // Numbered routing stays intact alongside custom delegation.
    expect(v2("main").flags.customRules).toBe(false);
  });

  it("puts Main bot's per-bot facts in <bot> (and desktopPrompts keeps legacy unchanged unless v2 is requested)", () => {
    const bot = section("bot");
    expect(bot).toContain("Kind: main bot");
    expect(bot).toContain("projects' and bots' inbox files");
    const profile = { name: "Main bot", role: "main" as const, folder: "/data/main", memoryPath: "memory.md", job: null, instructions: null, id: MAIN_BOT_ID };
    const base = botPrompts({ profile, inlineBlocks: true });
    const args = [profile, "claude", true, CORE_SLOT_ENTRIES, DEFAULT_ORCHESTRATION_RULES, true] as const;
    const legacy = desktopPrompts(base, ...args);
    expect(legacy.system.startsWith("<role>")).toBe(false);
    const upgraded = desktopPrompts(base, ...args, "v2");
    expect(upgraded.system.startsWith("<role>\n")).toBe(true);
    expect(upgraded.codexWorkerSystem.startsWith("<role>\n")).toBe(true);
    expect({ ...upgraded, system: "", codexWorkerSystem: "" }).toEqual({ ...legacy, system: "", codexWorkerSystem: "" });
  });
});

describe("M5 / B14: Maintainer on v2 + botling-maintainer skill", () => {
  const legacyInstr = `${maintainerInstructions("/data/plugins", "'/Apps/Botling 3' --check-plugin", "'/Apps/Botling 3' --component-shot")}\n${maintainerVisualToolRules("/data/browser-tools")}`;
  const full = textOf("maintainer", { folder: "/data/plugins", instructions: legacyInstr, slots: withPluginSlots([REPORT]) });
  const section = (name: SectionId, from = full) => from.slice(from.indexOf(`<${name}>\n`), from.indexOf(`</${name}>`));

  it("never writes <card>, keeps <show> with inline-report-block/inline-chart examples and app_component_usage", () => {
    expect(full).not.toContain("<card");
    const reply = section("reply");
    expect(reply).toContain('<show name="inline-report-block">');
    expect(reply).toContain('<show name="inline-chart">');
    expect(reply).toContain('<show name="component-name">{JSON}</show>');
    expect(reply).toContain("app_component_usage");
    expect(reply).toContain('"type":"kpi"');
    expect(reply).toContain('"kind":"waterfall"');
    expect(reply).toContain("<choices>");
    expect(reply).toContain("--render-report");
  });

  it("has Maintainer-accurate <role>, <invariants>, direct component-editor <work>, and moves build-first/shelf/visual-tool steps out of the system prompt", () => {
    expect(section("role")).toContain("You are Maintainer in Botling");
    const inv = section("invariants");
    expect(inv).toContain("the plugin library, and the browser site tools folder");
    expect(inv).toContain("<need-folder>");
    const work = section("work");
    expect(work).toContain('subagent_type="ccb-core:component-editor"');
    expect(work).toContain("app_send_message");
    expect(work).toContain("botling-maintainer skill");
    expect(work).toContain("PLUGINS.md");
    expect(work).toContain("without stealing focus");
    // Always-on legacy procedures moved to the botling-maintainer skill must not bloat the system prompt.
    expect(full).not.toContain("action: build-first");
    expect(full).not.toContain("action: live-on-board");
    expect(full).not.toContain("first save the target page's HTML");
    expect(full).not.toContain("20 components");
    expect(full).not.toContain("The user's instructions for this bot:");
    expect(full).not.toContain(".bot/card-scripts/");
  });

  it("gives Maintainer its own library/component resolution tags in <actions> and never tells it to send <component>/<plugin> to itself", () => {
    const actions = section("actions");
    for (const words of ["@Name", '<give-component bot="bot name">', '<take-component bot="bot name">', '<component-declined id="request id">', '<component-spec id="spec id">', "<need-folder>", "<new-bot", "<install>", '"/design"', "botling-maintainer skill"]) {
      expect(actions, words).toContain(words);
    }
    expect(actions).not.toContain("<component name=");
    expect(actions).not.toContain("<suggest-component");
    expect(actions).not.toContain("<plugin>");
    expect(actions).not.toContain("<sub-bot");
  });

  it("puts library path, PLUGINS.md, check/shot commands, and site-tools folder in <bot>, with clean fallbacks when commands are null", () => {
    const bot = section("bot");
    expect(bot).toContain("Folder: /data/plugins (plugin library)");
    expect(bot).toContain("Plugin guide: /data/plugins/PLUGINS.md");
    expect(bot).toContain("Plugin check: '/Apps/Botling 3' --check-plugin");
    expect(bot).toContain("Component shot: '/Apps/Botling 3' --component-shot");
    expect(bot).toContain("Browser site tools: /data/browser-tools");
    expect(bot).toContain(", and the browser site tools folder");
    const noTools = textOf("maintainer", { maintainer: { checkCommand: null, shotCommand: null, siteToolsFolder: "/x/browser-tools" } });
    const noToolsBot = section("bot", noTools);
    expect(noToolsBot).toContain("Plugin check: (unavailable)");
    expect(noToolsBot).toContain("Component shot: (unavailable)");
    expect(noToolsBot).toContain("Browser site tools: /x/browser-tools");
    expect(noToolsBot).toContain(", and the browser site tools folder");
    // When MaintainerFacts is null (default MAINTAINER_PROMPT_ID), commands fall back to (unavailable) and site tools omit the folder wording.
    const noFacts = textOf("maintainer", { maintainer: null });
    const noFactsBot = section("bot", noFacts);
    expect(noFactsBot).toContain("Plugin check: (unavailable)");
    expect(noFactsBot).toContain("Component shot: (unavailable)");
    expect(noFactsBot).toContain("Browser site tools: (not configured)");
    expect(noFactsBot).not.toContain(", and the browser site tools folder");
  });

  it("keeps Maintainer's legacy layout byte-identical (with legacy maintainerInstructions) when v2 is not enabled", () => {
    const profile = { name: "Maintainer", role: "manager" as const, folder: "/data/plugins", memoryPath: ".bot/memory.md", job: null, instructions: legacyInstr, id: MAINTAINER_ID };
    const base = botPrompts({ profile, inlineBlocks: true });
    const args = [profile, "claude", true, CORE_SLOT_ENTRIES, DEFAULT_ORCHESTRATION_RULES, true] as const;
    const legacy = desktopPrompts(base, ...args);
    expect(legacy.system.startsWith("<role>")).toBe(false);
    expect(legacy.system).toContain("action: build-first");
    const upgraded = desktopPrompts(base, ...args, "v2", DEFAULT_MAINTAINER_FACTS);
    expect(upgraded.system.startsWith("<role>\n")).toBe(true);
    expect(upgraded.system).not.toContain("action: build-first");
    expect(upgraded.system).not.toContain("<card");
    expect(upgraded.codexWorkerSystem.startsWith("<role>\n")).toBe(true);
    expect({ ...upgraded, system: "", codexWorkerSystem: "" }).toEqual({ ...legacy, system: "", codexWorkerSystem: "" });
  });

  it("identifies Maintainer via non-null MaintainerFacts even with a custom non-default profile.id (context.ts & desktopPrompts)", () => {
    const customId = "CUSTOM-MAINTAINER-ID";
    const profile = { name: "Maintainer", role: "manager" as const, folder: "/data/plugins", memoryPath: ".bot/memory.md", job: null, instructions: null, id: customId };
    const input = normalize({ profile, engine: "claude", inlineBlocks: true });
    const desktop: DesktopLayer = {
      profile: { role: "manager", id: customId, folder: "/data/plugins" },
      engine: "claude", claudeWorkers: true, slots: CORE_SLOT_ENTRIES, rules: DEFAULT_ORCHESTRATION_RULES, inlineBlocks: true,
      layout: "v2", maintainer: DEFAULT_MAINTAINER_FACTS,
    };
    const ctx = makeContext(input, desktop);
    expect(ctx.kind).toBe("maintainer");
    expect(ctx.flags.maintainer).toBe(true);
    expect(ctx.flags.desktopMaintainer).toBe(true);
    expect(ctx.flags.cards).toBe(false);
    expect(ctx.flags.v2).toBe(true);
    const base = botPrompts({ profile, inlineBlocks: true });
    const prompt = desktopPrompts(base, profile, "claude", true, CORE_SLOT_ENTRIES, DEFAULT_ORCHESTRATION_RULES, true, "v2", DEFAULT_MAINTAINER_FACTS).system;
    expect(prompt.startsWith("<role>\n")).toBe(true);
    expect(prompt).toContain("You are Maintainer in Botling");
    expect(prompt).toContain('<show name="inline-report-block">');
    expect(prompt).not.toContain("<card");
  });

  it("ensureMaintainerSkill writes botling-maintainer/SKILL.md atomically, holds all moved B14 procedures, is idempotent, and repairs drift", () => {
    const dir = mkdtempSync(join(tmpdir(), "maintainer-skill-"));
    try {
      const root = ensureMaintainerSkill(dir);
      expect(root).toBe(join(dir, "maintainer-skills"));
      const file = join(root!, MAINTAINER_SKILL_NAME, "SKILL.md");
      expect(existsSync(file)).toBe(true);
      const body = readFileSync(file, "utf8");
      expect(body).toBe(MAINTAINER_SKILL_TEXT);
      expect(body).toMatch(/^---\nname: botling-maintainer\ndescription: /);
      for (const words of [
        "PLUGINS.md", "ccb-core:component-editor", "ccb.surface", "ccb.setStatus",
        "at most 20 components", "<give-component bot=", "<take-component bot=", "<component-declined id=",
        "action: build-first", "action: live-on-board", "action: change", "action: shape", "action: build", "<component-spec id=",
        "app_browser_extract", "3-step visual-tool procedure", "Never report a visual tool done without that screenshot",
        "<need-folder>", QUOTE_USER_AGREED, "<new-bot name=", "ccb.bots.create",
        // B-1 component-shot rules: pass shot command to component-editor, read/embed contact-sheet.png, CLI flags/exit 1/verbatim Command, real outputs.
        "give every component editor that exact command in its handoff job so it checks its own work",
        "contact-sheet.png",
        "![name](contact sheet path)",
        "accompanying a `<component-spec>` answer",
        "--data <file.json>",
        "--folder <project folder>",
        "exits `1` when there are problems",
        "always run once verbatim as written",
        "<surface>.png",
        "tile-<size>.png",
        "report.json",
      ]) expect(body, words).toContain(words);
      expect(body).not.toContain("empty.png");
      // Idempotent when already current (inode unchanged — atomic rewrite would allocate a new inode).
      const ino1 = statSync(file).ino;
      expect(ensureMaintainerSkill(dir)).toBe(root);
      expect(statSync(file).ino).toBe(ino1);
      // Repairs stale or modified content.
      writeFileSync(file, "stale content");
      expect(ensureMaintainerSkill(dir)).toBe(root);
      expect(readFileSync(file, "utf8")).toBe(MAINTAINER_SKILL_TEXT);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("ensureMaintainerSkill returns null without throwing when maintainer-skills is blocked, and agentWiring handles null cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "maintainer-skill-blocked-"));
    try {
      // Block <dataDir>/maintainer-skills with a regular file so mkdirSync fails.
      writeFileSync(join(dir, "maintainer-skills"), "not a directory");
      expect(ensureMaintainerSkill(dir)).toBeNull();
      const fake = {
        maintainerId: MAINTAINER_ID,
        options: { dataDir: dir, pluginOverrides: null },
        plugins: { registry: { claudeParts: () => [], plugins: [], skillRoots: () => [], contributions: () => [], secretEnvironments: () => [] }, agentCommands: () => [] },
        skillPlace: CoreSend.prototype.skillPlace,
      };
      const wiring = CoreSend.prototype.agentWiring.call(fake as never, { id: MAINTAINER_ID });
      expect(wiring.skillRoots.some((root) => root.includes("maintainer-skills"))).toBe(false);
      expect(wiring.dirs.some((d) => d.includes(MAINTAINER_SKILLS_PLUGIN))).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("agentWiring scopes botling-maintainer skill ONLY to Maintainer (never to project bots, Main bot, or unspecified calls)", () => {
    const dir = mkdtempSync(join(tmpdir(), "maintainer-wiring-"));
    try {
      const fake = {
        maintainerId: MAINTAINER_ID,
        options: { dataDir: dir, pluginOverrides: null },
        plugins: { registry: { claudeParts: () => [], plugins: [], skillRoots: () => [], contributions: () => [], secretEnvironments: () => [] }, agentCommands: () => [] },
        skillPlace: CoreSend.prototype.skillPlace,
      };
      const none = CoreSend.prototype.agentWiring.call(fake as never);
      const main = CoreSend.prototype.agentWiring.call(fake as never, { id: MAIN_BOT_ID });
      const project = CoreSend.prototype.agentWiring.call(fake as never, { id: "11111111-1111-4111-8111-111111111111" });
      for (const wiring of [none, main, project]) {
        expect(wiring.skillRoots.some((root) => root.includes("maintainer-skills"))).toBe(false);
        expect(wiring.dirs.some((d) => d.includes(MAINTAINER_SKILLS_PLUGIN) || d.includes("maintainer"))).toBe(false);
      }
      expect(existsSync(join(dir, "maintainer-skills"))).toBe(false);

      const maint = CoreSend.prototype.agentWiring.call(fake as never, { id: MAINTAINER_ID });
      expect(maint.skillRoots).toContain(join(dir, "maintainer-skills"));
      expect(maint.dirs.some((d) => existsSync(join(d, "skills", MAINTAINER_SKILL_NAME, "SKILL.md")))).toBe(true);
      // Respects custom host.maintainerId (mutation guard).
      const custom = { ...fake, maintainerId: "CUSTOM-MAINTAINER-ID" };
      expect(CoreSend.prototype.agentWiring.call(custom as never, { id: MAINTAINER_ID }).skillRoots.some((r) => r.includes("maintainer-skills"))).toBe(false);
      expect(CoreSend.prototype.agentWiring.call(custom as never, { id: "CUSTOM-MAINTAINER-ID" }).skillRoots).toContain(join(dir, "maintainer-skills"));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("CoreSend.prompts and agentWiring respect custom maintainerId, MAINTAINER_ID fallback when undefined, and options.app.dataDir for siteToolsFolder", () => {
    const coreDir = mkdtempSync(join(tmpdir(), "m5-send-core-"));
    const appDir = mkdtempSync(join(tmpdir(), "m5-send-app-"));
    const pluginsDir = join(coreDir, "plugins");
    try {
      mkdirSync(pluginsDir, { recursive: true });
      writeFileSync(join(coreDir, "settings.json"), JSON.stringify({
        languageChoice: "en",
        inlineBlockGuidance: "all",
        promptLayout: { v2: [pluginsDir] },
      }));
      const makeSend = (maintainerId: string | undefined, appDataDir?: string) => new CoreSend({
        maintainerId,
        options: {
          dataDir: coreDir,
          checkCommand: "'/Apps/Botling 3' --check-plugin",
          shotCommand: "'/Apps/Botling 3' --component-shot",
          languages: ["en"],
          pluginOverrides: null,
          ...(appDataDir ? { app: { pid: null, dataDir: appDataDir, bundle: null, request: async () => ({ ok: true }) } } : {}),
        },
        profiles: [],
        plugins: {
          agentCommands: () => [],
          promptSlots: () => [],
          registry: { claudeParts: () => [], plugins: [], skillRoots: () => [], contributions: () => [], secretEnvironments: () => [] },
        },
      } as never);

      // Mutant #22: custom host.maintainerId produces v2 Maintainer prompt (not project head).
      const customProfile = { id: "CUSTOM-MAINTAINER-ID", name: "Maintainer", role: "manager" as const, avatar: "", folder: pluginsDir, storeDir: "", memoryPath: ".bot/memory.md", tools: [], job: null, problem: null, instructions: null };
      const customSys = makeSend("CUSTOM-MAINTAINER-ID").prompts(customProfile, "claude").system;
      expect(customSys.startsWith("<role>\n")).toBe(true);
      expect(customSys).toContain("You are Maintainer in Botling");
      expect(customSys).toContain('<show name="inline-report-block">');
      expect(customSys).toContain("Plugin check: '/Apps/Botling 3' --check-plugin");
      expect(customSys).toContain("Component shot: '/Apps/Botling 3' --component-shot");
      expect(customSys).not.toContain("<card");

      // Mutant #23: undefined host.maintainerId falls back to MAINTAINER_ID in both prompts() and agentWiring().
      const defaultProfile = { id: MAINTAINER_ID, name: "Maintainer", role: "manager" as const, avatar: "", folder: pluginsDir, storeDir: "", memoryPath: ".bot/memory.md", tools: [], job: null, problem: null, instructions: null };
      const fallbackSend = makeSend(undefined);
      const fallbackSys = fallbackSend.prompts(defaultProfile, "claude").system;
      expect(fallbackSys.startsWith("<role>\n")).toBe(true);
      expect(fallbackSys).toContain("Plugin check: '/Apps/Botling 3' --check-plugin");
      expect(fallbackSys).toContain("Component shot: '/Apps/Botling 3' --component-shot");
      expect(fallbackSys).toContain(`Browser site tools: ${join(coreDir, "browser-tools")}`);
      expect(fallbackSys).not.toContain("(unavailable)");
      expect(fallbackSys).not.toContain("(not configured)");
      const fallbackWiring = fallbackSend.agentWiring({ id: MAINTAINER_ID });
      expect(fallbackWiring.skillRoots).toContain(join(coreDir, "maintainer-skills"));
      expect(fallbackWiring.dirs.some((d) => existsSync(join(d, "skills", MAINTAINER_SKILL_NAME, "SKILL.md")))).toBe(true);

      // Mutant #24: distinct options.app.dataDir overrides options.dataDir for Browser site tools folder.
      const withAppSys = makeSend(MAINTAINER_ID, appDir).prompts(defaultProfile, "claude").system;
      expect(withAppSys).toContain(`Browser site tools: ${join(appDir, "browser-tools")}`);
      expect(withAppSys).not.toContain(join(coreDir, "browser-tools"));
    } finally {
      rmSync(coreDir, { recursive: true, force: true });
      rmSync(appDir, { recursive: true, force: true });
    }
  });

  it("Core end-to-end smoke: opt-in v2 for Main bot and Maintainer leaves other bots legacy, wires Maintainer's real commands & skill, and relays <component> without focus-stealing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "m5-core-smoke-"));
    const otherFolder = mkdtempSync(join(tmpdir(), "m5-other-proj-"));
    try {
      mkdirSync(join(otherFolder, ".bot"), { recursive: true });
      const OTHER_ID = "22222222-2222-4222-8222-222222222222";
      saveProjectRow(dir, { id: OTHER_ID, name: "other-proj", folder: otherFolder, avatar: "triangle" });
      writeFileSync(join(dir, "settings.json"), JSON.stringify({
        languageChoice: "en",
        inlineBlockGuidance: "all",
        promptLayout: { v2: [join(dir, "main"), join(dir, "plugins")] },
      }));
      const emitted: { type: string; [k: string]: unknown }[] = [];
      const deferred: { botId: string }[] = [];
      const core = new Core({
        dataDir: dir,
        checkCommand: "'/Apps/Botling 3' --check-plugin",
        shotCommand: "'/Apps/Botling 3' --component-shot",
        headConfig() { throw new Error("No live agent in unit smoke"); },
        emit(event) { emitted.push(event as unknown as { type: string }); },
        deferTurn(turn) { deferred.push({ botId: turn.botId }); return true; },
        deferStartup: true,
        routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0,
      });
      try {
        const bots = (core as any).bots as Map<string, any>;
        const mainBot = bots.get(MAIN_BOT_ID)!;
        const maintBot = bots.get(MAINTAINER_ID)!;
        const otherBot = bots.get(OTHER_ID)!;

        const mainPrompt = core.prompts(mainBot.profile, "claude").system;
        const maintPrompt = core.prompts(maintBot.profile, "claude").system;
        const otherPrompt = core.prompts(otherBot.profile, "claude").system;

        expect(mainPrompt.startsWith("<role>\n")).toBe(true);
        expect(mainPrompt).toContain("<card title=");
        expect(mainPrompt).not.toContain("<show");

        expect(maintPrompt.startsWith("<role>\n")).toBe(true);
        expect(maintPrompt).not.toContain("<card");
        expect(maintPrompt).toContain('<show name="inline-report-block">');
        expect(maintPrompt).toContain("Plugin check: '/Apps/Botling 3' --check-plugin");
        expect(maintPrompt).toContain("Component shot: '/Apps/Botling 3' --component-shot");
        expect(maintPrompt).toContain(`Browser site tools: ${join(dir, "browser-tools")}`);
        expect(maintPrompt).not.toContain("action: build-first");

        // Non-opted-in project bot stays on legacy.
        expect(otherPrompt.startsWith("<role>")).toBe(false);

        // Per-bot skill wiring on real Bot instances: ONLY Maintainer gets botling-maintainer.
        const mainWiring = mainBot.options.plugins();
        const otherWiring = otherBot.options.plugins();
        const maintWiring = maintBot.options.plugins();
        expect(mainWiring.skillRoots.some((r: string) => r.includes("maintainer-skills"))).toBe(false);
        expect(otherWiring.skillRoots.some((r: string) => r.includes("maintainer-skills"))).toBe(false);
        expect(maintWiring.skillRoots).toContain(join(dir, "maintainer-skills"));
        expect(maintWiring.dirs.some((d: string) => existsSync(join(d, "skills", MAINTAINER_SKILL_NAME, "SKILL.md")))).toBe(true);

        // Non-focus-stealing component request smoke: a bot's <component> request lands in Maintainer's chat
        // without emitting any focus-switch / select event or changing the asking bot's chat focus.
        const beforeEvents = emitted.length;
        (core as any).maintainer.handle(otherBot, [{ kind: "component", name: "weather-v2", request: "a weather card" }]);
        await new Promise((resolve) => setImmediate(resolve));
        const newEvents = emitted.slice(beforeEvents);
        expect(newEvents.some((e) => /select|focus|activate/i.test(e.type))).toBe(false);
        expect(core.shownChat).not.toBe(MAINTAINER_ID);
        expect(deferred.map((t) => t.botId)).toContain(MAINTAINER_ID);
        const maintRelays = maintBot.lines().filter((line: { role: string }) => line.role === "relay");
        expect(maintRelays.some((line: { text: string }) => line.text.includes('wants a new component "weather-v2"'))).toBe(true);
      } finally {
        await core.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(otherFolder, { recursive: true, force: true });
    }
  });
});

describe("M7: Codex and Antigravity heads on the v2 8-section schema", () => {
  const section = (name: SectionId, from: string) => from.slice(from.indexOf(`<${name}>\n`), from.indexOf(`</${name}>`)).trimEnd();
  const slotIds = new Set(["v2.reply-slot", "v2.state-slot", "v2.actions-slot"]);
  const userIds = new Set(["v2.bot-job", "v2.bot-instructions", "v2.bot-instructions-file", "v2.work-heads"]);

  it("every Codex and Antigravity head renders all eight sections in order with exact manifest slices and zero outside text", () => {
    for (const engine of ["codex", "agy"] as const) {
      for (const name of HEADS) {
        for (const options of [{}, { inlineBlocks: false }, { heads: true }, { tree: "/w/tree" }, { slots: withPluginSlots([REPORT]) }] as Options[]) {
          const ctx = v2(name, { ...options, engine });
          const composed = composeSystem(ctx);
          let at = 0;
          for (const sec of ORDER) {
            const open = composed.text.indexOf(`<${sec}>\n`, at);
            expect(open, `${engine} ${name}: <${sec}>`).toBe(at);
            const close = composed.text.indexOf(`\n</${sec}>`, open);
            expect(close, `${engine} ${name}: </${sec}>`).toBeGreaterThan(open);
            expect(composed.text.split(`<${sec}>\n`).length - 1, `${engine} ${name}: <${sec}> once`).toBe(1);
            at = close + `\n</${sec}>`.length + (sec === "bot" ? 0 : 2);
          }
          expect(at, `${engine} ${name}: nothing after </bot>`).toBe(composed.text.length);
          let prev = -1;
          for (const entry of composed.manifest) {
            expect(entry.start).toBeGreaterThan(prev);
            prev = entry.end;
            expect(composed.text.slice(entry.start, entry.end), `${engine} ${name}: ${entry.id}`).toBe(fragmentById(entry.id)!.text(ctx));
            expect(fragmentById(entry.id)!.section).toBe(entry.section);
          }
        }
      }
    }
  });

  it("Codex and Antigravity stay within every section budget and their engine total budgets (including <reply> with the report slot)", () => {
    const budgets: Record<"codex" | "agy", number> = { codex: V2_CODEX_HEAD_BUDGET, agy: V2_AGY_HEAD_BUDGET };
    const reportSizes = (label: string, engine: "codex" | "agy", name: (typeof HEADS)[number], options: Options = {}) => {
      const composed = composeSystem(v2(name, { ...options, engine }));
      const own = { ...composed, manifest: composed.manifest.filter((entry) => !slotIds.has(entry.id) && !userIds.has(entry.id)) };
      const sizes = sectionSizes(own);
      const total = Object.values(sizes).reduce((sum, n) => sum + n, 0);
      console.info(`v2 ${label}: ${JSON.stringify(sizes)} total=${total}/${budgets[engine]}`);
    };
    for (const engine of ["codex", "agy"] as const) {
      for (const name of HEADS) {
        for (const options of [{}, { inlineBlocks: false }, { heads: true }, { tree: "/w/tree" }] as Options[]) {
          const composed = composeSystem(v2(name, { ...options, engine }));
          const own = { ...composed, manifest: composed.manifest.filter((entry) => !slotIds.has(entry.id) && !userIds.has(entry.id)) };
          const sizes = sectionSizes(own);
          for (const sec of ORDER) expect(sizes[sec] ?? 0, `${engine} ${name} ${JSON.stringify(options)}: ${sec}`).toBeLessThanOrEqual(V2_SECTION_BUDGETS[sec]);
          expect(Object.values(sizes).reduce((sum, n) => sum + n, 0), `${engine} ${name}: total`).toBeLessThanOrEqual(budgets[engine]);
        }
        const withReport = composeSystem(v2(name, { engine, slots: withPluginSlots([REPORT]) }));
        const sizesWithReport = sectionSizes({ ...withReport, manifest: withReport.manifest.filter((entry) => !userIds.has(entry.id)) });
        expect(sizesWithReport.reply ?? 0, `${engine} ${name}: reply with report slot`).toBeLessThanOrEqual(V2_SECTION_BUDGETS.reply);
      }
    }
    reportSizes("codex manager", "codex", "manager");
    reportSizes("codex manager plain", "codex", "manager", { inlineBlocks: false });
    reportSizes("agy coord manager", "agy", "manager");
    reportSizes("agy coord sub", "agy", "sub");
    // Direct MCP mode also stays within every section budget and V2_AGY_HEAD_BUDGET.
    agyRuntime.enabled = false;
    for (const name of HEADS) {
      for (const options of [{}, { heads: true }, { tree: "/w/tree" }] as Options[]) {
        const composed = composeSystem(v2(name, { ...options, engine: "agy" }));
        const own = { ...composed, manifest: composed.manifest.filter((entry) => !slotIds.has(entry.id) && !userIds.has(entry.id)) };
        const sizes = sectionSizes(own);
        for (const sec of ORDER) expect(sizes[sec] ?? 0, `agyDirect ${name} ${JSON.stringify(options)}: ${sec}`).toBeLessThanOrEqual(V2_SECTION_BUDGETS[sec]);
        expect(Object.values(sizes).reduce((sum, n) => sum + n, 0), `agyDirect ${name}: total`).toBeLessThanOrEqual(V2_AGY_HEAD_BUDGET);
      }
      const withReport = composeSystem(v2(name, { engine: "agy", slots: withPluginSlots([REPORT]) }));
      const sizesWithReport = sectionSizes({ ...withReport, manifest: withReport.manifest.filter((entry) => !userIds.has(entry.id)) });
      expect(sizesWithReport.reply ?? 0, `agyDirect ${name}: reply with report slot`).toBeLessThanOrEqual(V2_SECTION_BUDGETS.reply);
    }
    reportSizes("agy direct manager", "agy", "manager");
    agyRuntime.enabled = true;
    // B17/B18: Codex and Antigravity v2 heads shrink dramatically relative to legacy.
    expect(textOf("manager", { engine: "codex" }).length).toBeLessThan(composeSystem(context("manager", { engine: "codex" })).text.length * 0.5);
    expect(textOf("manager", { engine: "agy" }).length).toBeLessThan(composeSystem(context("manager", { engine: "agy" })).text.length * 0.6);
  });

  it("§5 cache invariant: sections 1–7 are byte-identical across two different Codex bots and two different Antigravity bots of each kind", () => {
    const prefix = (text: string) => text.slice(0, text.indexOf("\n<bot>\n"));
    const slots = withPluginSlots([REPORT]);
    for (const engine of ["codex", "agy"] as const) {
      const a = prefix(textOf("manager", { engine, name: "eeg", folder: "/home/a/eeg", instructions: "Be brief.", slots }));
      const b = prefix(textOf("manager", { engine, name: "strength_predict", folder: "/Volumes/x/strength", instructions: null, slots }));
      expect(b, `${engine} projectHead T0`).toBe(a);
      const c = prefix(textOf("own", { engine, name: "alpha-bot", job: "Read alpha-bot feed at 08:00.", folder: "/home/a/alpha-bot", slots }));
      const d = prefix(textOf("own", { engine, name: "beta-bot", job: "Coach beta-bot daily.", folder: "/Volumes/x/beta-bot", slots }));
      expect(d, `${engine} ownBot T0`).toBe(c);
      const e = prefix(textOf("sub", { engine, slots }));
      const f = prefix(textOf("sub-job", { engine, slots }));
      expect(f, `${engine} subBot T0`).toBe(e);
      for (const text of [a, c, e]) {
        expect(text, `${engine} T0 leaks no bot/path`).not.toMatch(/\/home\/|\/Volumes\/x|eeg|strength|alpha-bot|beta-bot/);
      }
    }
  });

  it("through botPrompts + desktopPrompts: non-opted-in Codex/agy keep byte-identical legacy; v2 changes system and codexWorkerSystem", () => {
    const profile = { name: "Demo", role: "manager" as const, folder: "/p/demo", memoryPath: ".bot/memory.md", job: null, instructions: null, id: "m-id" };
    for (const engine of ["codex", "agy"] as const) {
      const base = botPrompts({ profile, engine, inlineBlocks: true });
      const args = [profile, engine, true, CORE_SLOT_ENTRIES, DEFAULT_ORCHESTRATION_RULES, true] as const;
      const legacy = desktopPrompts(base, ...args);
      expect(desktopPrompts(base, ...args, "legacy").system).toBe(legacy.system);
      expect(legacy.system.startsWith("<role>")).toBe(false);
      expect(legacy.codexWorkerSystem.startsWith("<role>")).toBe(false);
      const asked = desktopPrompts(base, ...args, "v2");
      expect(asked.system.startsWith("<role>\n")).toBe(true);
      expect(asked.system).not.toBe(legacy.system);
      expect(asked.codexWorkerSystem.startsWith("<role>\n")).toBe(true);
      expect({ ...asked, system: "", codexWorkerSystem: "" }).toEqual({ ...legacy, system: "", codexWorkerSystem: "" });
    }
  });

  it("B17/B18 & L-023 for Codex: <show> + inline blocks + monitors + checkpoint + reviewer + scope contract; never <card>, Artifact, /design, app_cancel_task, app_reconcile_report, Grep or legacy 10.6k policy", () => {
    const text = textOf("manager", { engine: "codex", slots: withPluginSlots([REPORT]) });
    // Required Codex capabilities & contracts:
    for (const expected of [
      "<show name=\"inline-report-block\">", "<show name=\"inline-chart\">", "app_component_usage",
      "app_handoff", "app_send_message", "app_task_checkpoint", "app_monitor_start", "app_monitor_status", "app_monitor_cancel",
      "scope contract", "implementation_authorized", "file release grants no authorization", "Files touched",
      "Codex's reviewer refuses", QUOTE_USER_ALLOWED, "app_routines", "app_note_*",
      "<component name=", "<suggest-component name=", "<plugin>", "<install>", "<sub-bot", "<whiteboard",
      "Where Codex's own guidance differs from this text, this text applies", "Results stay local", ".bot/card-scripts/",
    ]) expect(text, `codex must have ${expected}`).toContain(expected);
    // Forbidden capabilities & removed B17/B18 boilerplate (L-023):
    for (const forbidden of [
      "<card", "\"/design\"", "app_cancel_task", "app_reconcile_report",
      "Claude Code auto mode classifier", "Grep", "where.mjs",
      "App-owned Codex delegation policy:", "Do not delegate to native subagents", "Validation default:",
    ]) expect(text, `codex must NOT have ${forbidden}`).not.toContain(forbidden);
    expect(text, "codex must NOT name the Artifact tool").not.toMatch(/\bArtifact\b/);
    expect(text.slice(0, text.indexOf("\n<bot>\n")), "codex sections 1-7 must NOT mention Artifact").not.toContain("Artifact");

    // M9/M11/M13: Codex flags.blocks=true emits REPLY_SHAPES_CODEX_BLOCKS + EXAMPLES_CODEX_BLOCKS and excludes plain/show-only fragments.
    const codexReply = section("reply", text);
    expect(codexReply).toContain("CEO brevity: ≤3 short sentences");
    expect(codexReply).toContain("You: A 完成，B 31/50（14:20）。");
    expect(codexReply).not.toContain("<show name=\"exact name\">JSON</show>");
    expect(codexReply).not.toContain("or a matching component via <show>");
    expect(codexReply).not.toContain("需要最新數據我再派 worker 查");
    // M15 & M17: Codex <work> includes <no-reply/> monitor rule; <state> uses delegated archive wording (not direct).
    expect(section("work", text)).toContain("Only a monitor tick with nothing new gets <no-reply/>");
    expect(section("state", text)).toContain("delegate archive searches and memory updates to a worker");
    expect(section("state", text)).not.toContain("read only what you need when looking further back than memory");

    // When inlineBlocks is false, Codex gets REPLY_SHAPES_CODEX_PLAIN + REPLY_SHOW_CODEX + EXAMPLES_PLAIN_DECISION and NO inline blocks.
    const plain = textOf("manager", { engine: "codex", inlineBlocks: false });
    const plainReply = section("reply", plain);
    expect(plainReply).toContain("or a matching component via <show>");
    expect(plainReply).toContain("<show name=\"exact name\">JSON</show>");
    expect(plainReply).toContain("app_component_usage");
    expect(plainReply).toContain("需要最新數據我再派 worker 查");
    expect(plainReply).not.toContain("CEO brevity: ≤3 short sentences");
    expect(plainReply).not.toContain("You: A 完成，B 31/50（14:20）。");
    expect(plain).not.toContain("inline-report-block");
    expect(plain).not.toContain("inline-chart");

    // Two-head <handoff to="claude"> in <engine> ONLY when Claude is an enabled peer with handoffs (including omitted heads.engines default, B1).
    expect(text).not.toContain("<handoff");
    const withClaude = textOf("manager", { engine: "codex", heads: ["claude", "codex"] });
    expect(section("engine", withClaude)).toContain(`<handoff to="claude">`);
    expect(section("work", withClaude)).toContain("<handoff");
    const withOmittedEngines = textOf("manager", { engine: "codex", heads: { handoffs: true, limits: DEFAULT_HEADS_LIMITS } });
    expect(section("engine", withOmittedEngines)).toContain(`<handoff to="claude">`);
    expect(section("work", withOmittedEngines)).toContain("<handoff");
    const withAgyOnly = textOf("manager", { engine: "codex", heads: ["codex", "agy"] });
    expect(section("engine", withAgyOnly)).not.toContain(`<handoff to="claude">`);
    expect(section("work", withAgyOnly)).toContain("<handoff");
    // M4a: handoffs: false suppresses <handoff> even when Claude is a configured peer.
    const codexHandoffsOff = textOf("manager", { engine: "codex", heads: { handoffs: false, engines: ["codex", "claude"], limits: DEFAULT_HEADS_LIMITS } });
    expect(section("engine", codexHandoffsOff)).not.toContain("<handoff");
    expect(section("work", codexHandoffsOff)).not.toContain("<handoff");

    // Codex subBot omits parent-only relay/follow/sub-bot actions and includes sub-bot handoff/progress rules.
    const sub = textOf("sub", { engine: "codex" });
    expect(section("work", sub)).toContain("(From your project bot)");
    expect(section("work", sub)).not.toContain("(From the main bot)");
    expect(section("state", sub)).not.toContain("The main bot follows you");
    expect(section("actions", sub)).not.toContain("<sub-bot");
    expect(section("actions", sub)).toContain("<component name=");
  });

  it("L-023 for Antigravity coordinator mode: exact worker tool set + approval/steering rules + sub-bot tags; never <card>, <show>, <component>, <plugin>, <whiteboard>, monitors, Artifact, /design, Grep or card-scripts", () => {
    const text = textOf("manager", { engine: "agy", slots: withPluginSlots([REPORT]) });
    expect(v2("manager", { engine: "agy" }).flags.publishing).toBe("localOnly");
    for (const expected of [
      "app_handoff", "app_send_message", "task_id and run", "app_cancel_task", "app_task_checkpoint", "app_reconcile_report",
      "scope contract", "implementation_authorized", "file release grants no authorization", "Files touched",
      "Full permission", "In-turn steering of this head is unsupported", "app_routines", "app_note_*",
      "@Name", "<install>", "<sub-bot", "When your wake note lists sub bots",
      "Where Antigravity's own guidance differs from this text, this text applies", "Results stay local",
      "peer handoff tags are unavailable", "--render-report",
    ]) expect(text, `agy must have ${expected}`).toContain(expected);

    for (const forbidden of [
      "<card", "<show", "inline-report-block", "inline-chart", "app_component_usage",
      "\"/design\"", "<component", "<suggest-component", "<plugin", "<whiteboard",
      "app_monitor_", "monitor tick", "Grep", ".bot/card-scripts/", "where.mjs",
      "Claude Code auto mode classifier", "Codex's reviewer",
    ]) expect(text, `agy must NOT have ${forbidden}`).not.toContain(forbidden);
    expect(text, "agy must NOT name the Artifact tool").not.toMatch(/\bArtifact\b/);
    expect(text.slice(0, text.indexOf("\n<bot>\n")), "agy sections 1-7 must NOT mention Artifact").not.toContain("Artifact");

    // B2: WORK_AGY matches AgyAcpAdapter.steersRunning = true, covers answering <app_worker_note kind="question">, and head steering stays in <engine>.
    const agyWork = section("work", text);
    expect(agyWork).not.toContain("cannot be steered while busy");
    expect(agyWork).toContain("answer <app_worker_note kind=\"question\">");
    expect(agyWork).toContain("a busy worker reads it at its next tool call (or next run if it finishes first), and an idle worker starts its next run");
    expect(section("engine", text)).toContain("In-turn steering of this head is unsupported; messages arriving while you work are queued.");
    // M8, M12, M14, M15, M17, M18: exact coordinator fragments and exclusion of direct-mode fragments.
    expect(section("role", text)).toContain("hand real work to workers");
    expect(section("role", text)).not.toContain("botling MCP tools");
    expect(section("reply", text)).toContain("state what is missing and how you will get it");
    expect(section("reply", text)).toContain("需要最新數據我再派 worker 查");
    for (const directOnly of ["read_file", "write_file", "run_command", "unavailable in this mode"]) expect(agyWork, `agy coord must NOT have ${directOnly}`).not.toContain(directOnly);
    expect(agyWork).toContain("Only a background wake with nothing new gets <no-reply/>");
    expect(section("state", text)).toContain("delegate archive searches and memory updates to a worker");
    expect(section("state", text)).not.toContain("read only what you need when looking further back than memory");
    expect(section("state", text)).toContain("app_note_*");
    expect(section("state", text)).toContain("app_routines");
    expect(section("actions", text)).toContain("moves workers you started");

    // Two-head Antigravity mentions the <handoff> protocol when handoffs: true, and suppresses it when handoffs: false (M4c).
    const twoHead = textOf("manager", { engine: "agy", heads: ["claude", "agy"] });
    expect(section("engine", twoHead)).toContain("peer handoffs use the <handoff> protocol in <work>");
    expect(section("engine", twoHead)).not.toContain("peer handoff tags are unavailable");
    expect(section("work", twoHead)).toContain("<handoff");
    const agyHandoffsOff = textOf("manager", { engine: "agy", heads: { handoffs: false, engines: ["claude", "agy"], limits: DEFAULT_HEADS_LIMITS } });
    expect(section("engine", agyHandoffsOff)).not.toContain("<handoff");
    expect(section("engine", agyHandoffsOff)).toContain("peer handoff tags are unavailable");
    expect(section("work", agyHandoffsOff)).not.toContain("<handoff");

    // Antigravity subBot omits sub-bot creation and main-bot follow rules.
    const sub = textOf("sub", { engine: "agy" });
    expect(section("work", sub)).toContain("(From your project bot)");
    expect(section("work", sub)).not.toContain("(From the main bot)");
    expect(section("state", sub)).not.toContain("When your wake note lists sub bots");
    expect(section("actions", sub)).not.toContain("<sub-bot");
    expect(section("actions", sub)).toContain("@Name");
  });

  it("L-023 for Antigravity direct MCP mode (agyWorkerRuntimeEnabled() === false): exposes botling MCP tools and forbids worker tool names", () => {
    agyRuntime.enabled = false;
    const text = textOf("manager", { engine: "agy", slots: withPluginSlots([REPORT]) });
    for (const expected of [
      "botling MCP tools", "read_file, write_file, run_command", "direct MCP mode",
      "makes a new sub bot", "Results stay local",
      "read it with read_file", "routines.cron",
      "read only what you need when looking further back than memory",
      "In-turn steering of this head is unsupported; messages arriving while you work are queued.",
    ]) expect(text, `agy direct must have ${expected}`).toContain(expected);
    for (const forbidden of [
      "app_handoff", "app_send_message", "app_cancel_task", "app_task_checkpoint", "app_reconcile_report",
      "app_note_", "app_routines",
      "hand real work to workers", "moves workers you started", "delegate reads",
      "delegate archive searches and memory updates to a worker",
      "<card", "<show", "Grep", "<whiteboard",
    ]) expect(text, `agy direct must NOT have ${forbidden}`).not.toContain(forbidden);
    expect(text, "agy direct must NOT name the Artifact tool").not.toMatch(/\bArtifact\b/);
    expect(text.slice(0, text.indexOf("\n<bot>\n")), "agy direct sections 1-7 must NOT mention Artifact").not.toContain("Artifact");
  });

  it("custom OrchestrationRules replace core delegation words in <work> for Codex and Antigravity while keeping T0 bot-neutral", () => {
    const customRules: OrchestrationRules = {
      ...DEFAULT_ORCHESTRATION_RULES,
      section: (id, caps, ctx) => id === "coordinator"
        ? [{ id: "custom.coord", kind: "P", text: `Custom ${caps.name} coordinator rule for v2.` }]
        : DEFAULT_ORCHESTRATION_RULES.section(id, caps, ctx),
    };
    for (const engine of ["codex", "agy"] as const) {
      const ctx = v2("manager", { engine, rules: customRules, tree: "/w/custom-tree" });
      expect(ctx.flags.customRules, `${engine} customRules`).toBe(true);
      const composed = composeSystem(ctx).text;
      const work = section("work", composed);
      expect(work, `${engine} custom work`).toContain(`Custom ${engine === "codex" ? "Codex" : "Antigravity"} coordinator rule for v2.`);
      // M3e & M3f: core WORK_CODEX / WORK_AGY text must not be duplicated alongside custom rules.
      expect(work, `${engine} omits core coordinator text`).not.toContain(engine === "codex" ? "Coordinator with no shell/file tools:" : "Coordinator with no local shell/file tools:");
      expect(work, `${engine} omits core authorization paragraph`).not.toContain("Preserve authorization phase:");
      // Worktree path belongs in <bot>, never in <work> (T0 cache invariant).
      expect(work, `${engine} work has no worktree path`).not.toContain("/w/custom-tree");
      expect(section("bot", composed)).toContain("/w/custom-tree");
    }
    // M3c: agyDirect ignores custom coordinator rules (no delegationPolicy or app_handoff leak).
    agyRuntime.enabled = false;
    const directCtx = v2("manager", { engine: "agy", rules: customRules });
    expect(directCtx.flags.customRules).toBe(false);
    const directWork = section("work", composeSystem(directCtx).text);
    expect(directWork).not.toContain("Custom Antigravity coordinator rule for v2.");
    expect(directWork).not.toContain("app_handoff");
    expect(directWork).toContain("read_file, write_file, run_command");
  });
});
