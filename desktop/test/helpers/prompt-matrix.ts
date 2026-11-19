// The render matrix of the prompt architecture (docs: .bot/artifacts/prompt-architecture/design.md §6, step M1).
//
// Every combination of engine, bot kind, settings and plugin sections that `botPrompts` + `desktopPrompts` can be called with,
// rendered and hashed. test/fixtures/prompt-matrix.json holds the SHA-256 of each combination as the code wrote it before M1
// (the patch chain of `desktopPrompts`); the builder in src/core/prompt-arch/ must give the same bytes for every one of them.
// M2 (plugin slots, 2026-11-20) re-recorded it on purpose: a plugin gives one-line slot entries (reply.output, actions.tags, state.extra) instead of
// free sections, the report plugin's text moved into its skill, and the report page sentences are the core's.
// A prompt change made on purpose re-records the fixture (see prompt-matrix.test.ts) and says so in the commit.
//
// The matrix is a seeded enumeration, not a recording of calls: the same code gives the same cases on any machine. A full
// factorial of every setting is millions of cases, so it is the union of
//   - `corner`: the full factorial of the settings that change the text most (engine pair × bot kind × inline guidance × app
//     workers × delegation × plugin slot entries), the others at one default;
//   - `identity`: engine pair × bot kind × heads × worktree × instructions × results × language, the rest at one default;
//   - `random`: 6,000 draws over every setting at once (seed below).
import { createHash } from "node:crypto";
import { botPrompts, CORE_SLOT_ENTRIES, desktopPrompts, withPluginSlots, type BotPrompts, type HeadsSettings, type ResultPublishing, type SlotEntry } from "../../src/core/prompts";
import { maintainerInstructions, maintainerVisualToolRules } from "../../src/core/maintainer-text";
import { DEFAULT_ORCHESTRATION_RULES, type OrchestrationRules } from "../../src/core/orchestration/default-rules";
import type { Engine } from "../../src/core/heads";
import { REPORT_SLOT } from "../report-section";

export const MAINTAINER_ID = "DEC0DE00-0000-4000-8000-00000000DEC0";
const FOLDER = "/p/repo";
const TREE = "/w/repo-fix";
const TOOL = { command: "'/Apps/Botling 3' --render-report", docs: "/x/report-blocks.md" };
const ENGINES: Engine[] = ["claude", "codex", "agy"];

type Role = "main" | "manager" | "bot";
interface Kind { name: string; role: Role; id?: string; parent?: string; plugin?: string; job: string | null; folder: string; memoryPath: string; maintainer?: true }
/** The bot kinds the app has: the main bot, a project bot, a bot of its own, sub bots (of a project, of a plugin), Maintainer. */
export const KINDS: Kind[] = [
  { name: "main", role: "main", id: "main-id", job: null, folder: "/home/u", memoryPath: "memory.md" },
  { name: "manager", role: "manager", id: "mgr-id", job: null, folder: FOLDER, memoryPath: ".bot/memory.md" },
  { name: "manager-noid", role: "manager", job: null, folder: FOLDER, memoryPath: ".bot/memory.md" },
  { name: "own", role: "bot", id: "own-id", job: "Read the news at 08:00.", folder: "/home/u/bots/news", memoryPath: ".bot/memory.md" },
  { name: "sub", role: "manager", id: "sub-id", parent: "mgr-id", job: null, folder: FOLDER, memoryPath: ".bot/sub-bots/sub-id/memory.md" },
  { name: "sub-job", role: "bot", id: "sub2-id", parent: "mgr-id", job: "Review the diff.", folder: FOLDER, memoryPath: ".bot/sub-bots/sub2-id/memory.md" },
  { name: "plugin-sub", role: "bot", id: "psub-id", parent: "mgr-id", plugin: "acme.coach", job: "Coach the user.", folder: FOLDER, memoryPath: ".bot/sub-bots/psub-id/memory.md" },
  { name: "maintainer", role: "manager", id: MAINTAINER_ID, job: null, folder: "/lib", memoryPath: ".bot/memory.md", maintainer: true },
];

const HEADS: (HeadsSettings | null)[] = [
  null,
  { handoffs: true, limits: { discussion: 3, review: 2, handoffs: 6 } },
  { handoffs: false, engines: ["claude", "codex", "agy"], limits: { discussion: 1, review: 1, handoffs: 2 } },
  { handoffs: true, engines: ["codex", "agy"], limits: { discussion: 2, review: 2, handoffs: 4 } },
];

type PluginEntry = SlotEntry & { plugin: string };
const ALL_ROLES = ["main", "manager", "bot"] as const;
const REPORT_NO_TOOL: PluginEntry = { plugin: "botling.report", id: REPORT_SLOT.id, slot: REPORT_SLOT.slot, line: REPORT_SLOT.line, roles: REPORT_SLOT.roles };
const REPORT: PluginEntry = { ...REPORT_NO_TOOL, tool: TOOL };
const PIN: PluginEntry = { plugin: "botling.pin-area", id: "botling.pin-area.cards", slot: "actions.tags", line: "Pin cards: <pin>JSON</pin> at the end of a reply; load the pin-area skill (botling.pin-area) for the format.", roles: ALL_ROLES };
const SHOW_ALL: PluginEntry = { plugin: "acme", id: "acme.show", slot: "actions.tags", line: "Acme: <acme>JSON</acme> after the show line.", roles: ALL_ROLES };
const RESULTS_PLAIN: PluginEntry = { plugin: "acme", id: "acme.results", slot: "reply.output", line: "Acme results rule for {{artifacts:acme/out}} via {{command}}.", roles: ALL_ROLES };
const RESULTS_TOOL: PluginEntry = { plugin: "acme", id: "acme.results2", slot: "reply.output", line: "Second results line, docs {{docs}}.", roles: ["manager", "bot"], tool: { command: "acme-cmd", docs: "/a b/guide.md" } };
const STATE_EXTRA: PluginEntry = { plugin: "acme", id: "acme.state", slot: "state.extra", line: "Acme state: the shelf is in {{artifacts:acme/shelf}}.", roles: ALL_ROLES };
const FILTERED: PluginEntry[] = [
  { plugin: "acme", id: "acme.codex-only", slot: "actions.tags", line: "Codex-only tag line.", roles: ALL_ROLES, engines: ["codex"] },
  { plugin: "acme", id: "acme.cards", slot: "actions.tags", line: "Needs components: <acme-card>JSON</acme-card>.", roles: ["manager", "bot"], requires: ["components"] },
  { plugin: "acme", id: "acme.main-only", slot: "reply.output", line: "Main-bot-only output line.", roles: ["main"] },
];
const SECTION_SETS: { name: string; sections: readonly SlotEntry[] }[] = [
  { name: "core", sections: CORE_SLOT_ENTRIES },
  { name: "none", sections: [] },
  { name: "report", sections: withPluginSlots([REPORT]) },
  { name: "report+pin", sections: withPluginSlots([REPORT, PIN]) },
  { name: "odd", sections: withPluginSlots([SHOW_ALL, RESULTS_PLAIN, RESULTS_TOOL, PIN, STATE_EXTRA, ...FILTERED]) },
  // The report entry without a resolved command: its line is not told (no `tool`), the results rule keeps its page sentences.
  { name: "report-no-tool", sections: withPluginSlots([REPORT_NO_TOOL]) },
];

const OTHER_RULES: OrchestrationRules = {
  ...DEFAULT_ORCHESTRATION_RULES,
  claudeLine: () => [{ id: "x", kind: "P", text: "- OTHER $& LINE" }],
  claudeMainLine: () => [{ id: "m", kind: "P", text: "- OTHER MAIN $1 LINE" }],
  onRequestLine: () => [{ id: "o", kind: "P", text: "- OTHER ON-REQUEST LINE" }],
  workerRules: () => ({ lookup: { id: "l", kind: "P", text: "LOOKUP?" }, reportBlock: { id: "r", kind: "P", text: "BLOCK?" } }),
};

export interface MatrixCase {
  engine: Engine;
  /** The engine `desktopPrompts` is told (the app passes the same one; a few tests do not). */
  desktopEngine: Engine;
  kind: number;
  /** `desktopPrompts` gets a bare profile (role, and id/parent/plugin/instructionsFile/delegation only when set), not the one botPrompts had. */
  bareDesktopProfile: boolean;
  instructions: string | null;
  instructionsFile: string | null;
  tree: "none" | "tree" | "same-as-folder";
  results: ResultPublishing;
  language: "en" | "zh-Hant";
  heads: number;
  inlineBlocks: boolean;
  desktopInlineBlocks: boolean;
  claudeWorkers: boolean;
  delegation: "onRequest" | null;
  sections: number;
  otherRules: boolean;
  agyRuntime: boolean;
  parentName: string | null;
}

const RESULTS: ResultPublishing[] = ["artifactUnlessSensitive", "localOnly", "artifactAlways"];
const BASE: MatrixCase = {
  engine: "claude", desktopEngine: "claude", kind: 1, bareDesktopProfile: false, instructions: "Prefer small diffs.", instructionsFile: null, tree: "none",
  results: "artifactUnlessSensitive", language: "en", heads: 0, inlineBlocks: true, desktopInlineBlocks: true, claudeWorkers: true, delegation: null,
  sections: 2, otherRules: false, agyRuntime: true, parentName: "botling",
};

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const RANDOM_DRAWS = 6000;
export const SEED = 20261119;

export function* matrixCases(): Generator<MatrixCase> {
  // corner: the settings that change the text the most.
  for (const engine of ENGINES) for (let kind = 0; kind < KINDS.length; kind++) for (const [inlineBlocks, desktopInlineBlocks] of [[false, false], [true, true], [true, false], [false, true]])
    for (const claudeWorkers of [true, false]) for (const delegation of [null, "onRequest"] as const) for (let sections = 0; sections < SECTION_SETS.length; sections++)
      yield { ...BASE, engine, desktopEngine: engine, kind, inlineBlocks, desktopInlineBlocks, claudeWorkers, delegation, sections };
  // engine pairs the tests use (a head written for one engine patched as another).
  for (const engine of ENGINES) for (const desktopEngine of ENGINES) if (engine !== desktopEngine) for (let kind = 0; kind < KINDS.length; kind++)
    for (const inlineBlocks of [false, true]) for (const claudeWorkers of [true, false]) for (const sections of [0, 2, 4])
      yield { ...BASE, engine, desktopEngine, kind, inlineBlocks, desktopInlineBlocks: inlineBlocks, claudeWorkers, sections };
  // identity: who the bot is and what it is told about itself.
  for (const engine of ENGINES) for (let kind = 0; kind < KINDS.length; kind++) for (let heads = 0; heads < HEADS.length; heads++)
    for (const tree of ["none", "tree", "same-as-folder"] as const) for (const instructions of [null, "Prefer small diffs.\nSecond line."]) for (const instructionsFile of [null, "/p/instr.md"])
      for (const results of RESULTS) for (const language of ["en", "zh-Hant"] as const)
        yield { ...BASE, engine, desktopEngine: engine, kind, heads, tree, instructions, instructionsFile, results, language, sections: 3 };
  // random: everything at once.
  const rnd = mulberry32(SEED);
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)]!;
  for (let i = 0; i < RANDOM_DRAWS; i++) {
    const engine = pick(ENGINES);
    const same = rnd() < 0.85;
    const inlineBlocks = pick([true, false]);
    yield {
      engine, desktopEngine: same ? engine : pick(ENGINES), kind: Math.floor(rnd() * KINDS.length), bareDesktopProfile: rnd() < 0.2,
      instructions: pick([null, "Prefer small diffs.", "Line one.\nLine two."]), instructionsFile: pick([null, null, "/p/instr.md"]), tree: pick(["none", "none", "tree", "same-as-folder"] as const),
      results: pick(RESULTS), language: pick(["en", "zh-Hant"] as const), heads: Math.floor(rnd() * HEADS.length), inlineBlocks, desktopInlineBlocks: rnd() < 0.9 ? inlineBlocks : !inlineBlocks,
      claudeWorkers: pick([true, true, false]), delegation: pick([null, null, "onRequest"] as const), sections: Math.floor(rnd() * SECTION_SETS.length), otherRules: rnd() < 0.15,
      agyRuntime: rnd() < 0.8, parentName: pick([null, "botling"]),
    };
  }
}

export function describeCase(c: MatrixCase): string {
  return JSON.stringify({ ...c, kind: KINDS[c.kind]!.name, heads: HEADS[c.heads] ? c.heads : null, sections: SECTION_SETS[c.sections]!.name });
}

/** Both calls the app makes, for one case. `desktopPrompts(botPrompts(…), …)` as send.ts does it. */
export function renderCase(c: MatrixCase): { base: BotPrompts; desktop: BotPrompts } {
  const kind = KINDS[c.kind]!;
  const rules = c.otherRules ? OTHER_RULES : DEFAULT_ORCHESTRATION_RULES;
  const instructions = kind.maintainer ? `${maintainerInstructions("/lib", "check-cmd", "shot-cmd")}\n${maintainerVisualToolRules("/data/browser-tools")}` : c.instructions;
  const profile = {
    name: kind.maintainer ? "Maintainer" : kind.name, role: kind.role, folder: kind.folder, memoryPath: kind.memoryPath, job: kind.job, instructions,
    ...(kind.id ? { id: kind.id } : {}), ...(kind.parent ? { parent: kind.parent } : {}),
  };
  const desktopProfile = c.bareDesktopProfile
    ? { role: kind.role, ...(kind.id ? { id: kind.id } : {}), ...(c.delegation ? { delegation: c.delegation } : {}) }
    : { ...profile, ...(kind.plugin ? { plugin: kind.plugin } : {}), ...(c.instructionsFile ? { instructionsFile: c.instructionsFile } : {}), ...(c.delegation ? { delegation: c.delegation } : {}) };
  const attached = c.tree === "tree" ? TREE : c.tree === "same-as-folder" ? kind.folder : null;
  (globalThis as { __promptMatrixAgyRuntime?: boolean }).__promptMatrixAgyRuntime = c.agyRuntime;
  const base = botPrompts({
    profile, engine: c.engine, heads: HEADS[c.heads], language: c.language, results: c.results, workingFolder: attached, rules, inlineBlocks: c.inlineBlocks,
    parentName: kind.parent ? c.parentName : null,
  });
  const desktop = desktopPrompts(base, desktopProfile as never, c.desktopEngine, c.claudeWorkers, SECTION_SETS[c.sections]!.sections, rules, c.desktopInlineBlocks);
  return { base, desktop };
}

const FIELDS = ["system", "codexWorkerSystem", "headsRule", "wake", "tidy", "handoff", "resume"] as const;
/** 16 hex characters of SHA-256 over every text both calls return, and whether `desktopPrompts` handed back the object it was given. */
export function digestCase(c: MatrixCase): string {
  const { base, desktop } = renderCase(c);
  const hash = createHash("sha256");
  hash.update(JSON.stringify([FIELDS.map((field) => base[field]), FIELDS.map((field) => desktop[field]), desktop === base]));
  return hash.digest("hex").slice(0, 16);
}

/** The one text-for-text list of cases, to count and to index. */
export function allCases(): MatrixCase[] { return [...matrixCases()]; }
