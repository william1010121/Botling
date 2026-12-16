// The schema constants of the prompt architecture that plugins also read (design.md §3.2): which slots a plugin may fill, how long its line may be,
// and the abilities a line may require. Pure values: the plugin manifest check (plugins/contributions.ts) imports this file, so it imports nothing.

/** The slots of the schema. `work.rules` is the orchestration plugin's typed rules (orchestration/default-rules.ts), never free text from a plugin. */
export const SLOT_IDS = ["reply.output", "actions.tags", "state.extra", "work.rules"] as const;
export type SlotId = (typeof SLOT_IDS)[number];
/** The slots a plugin's `promptSlots` may name. */
export const PLUGIN_SLOT_IDS = ["reply.output", "actions.tags", "state.extra"] as const;
export type PluginSlotId = (typeof PLUGIN_SLOT_IDS)[number];

/** What a slot takes: `entry` characters of one line per plugin entry, `total` for everything in the slot (design.md §3.2). */
export const SLOT_CAPS: Readonly<Record<PluginSlotId, { entry: number; total: number }>> = {
  "reply.output": { entry: 400, total: 800 },
  "actions.tags": { entry: 240, total: 1_200 },
  "state.extra": { entry: 240, total: 600 },
};

/** The abilities a slot line may require (`requires`): a line about components never reaches Antigravity, which draws none (L-023). */
export const SLOT_CAPABILITIES = ["components"] as const;
export type SlotCapability = (typeof SLOT_CAPABILITIES)[number];
/** The engines a slot line may be limited to (`engines`). */
export const SLOT_ENGINES = ["claude", "codex", "agy"] as const;
/** The bots a slot line may be for (`roles`): the main bot, a project's manager, a bot of its own. */
export const SLOT_ROLES = ["main", "manager", "bot"] as const;
export type SlotRole = (typeof SLOT_ROLES)[number];

/** A legacy `promptSections` anchor and the slot it maps to for one release (a warning says so, the next release refuses it). */
export const LEGACY_ANCHOR_SLOT: Readonly<Record<"show" | "results" | "end", PluginSlotId>> = { results: "reply.output", show: "actions.tags", end: "actions.tags" };

/**
 * The size of each section of the v2 layout, in characters (design.md §1: head budgets). `bot` is the fixed facts only: the user's job and instructions come on top.
 * A test reports the sizes and fails when a section is over (prompt-arch-v2.test.ts).
 */
// The inline visual rule and two fenced examples add about 850 characters to <reply> for every head.
// 2026-12-16: work 2,200 → 2,600 (main bot's 3,500 → 3,700) for the wait hand-back watch (v2.work-wait-watch: a worker's long wait is watched, then that worker resumed).
export const V2_SECTION_BUDGETS = { role: 700, invariants: 1_000, reply: 2_400, work: 2_600, state: 1_400, actions: 1_400, engine: 900, bot: 1_500 } as const;
/** The whole v2 head text without the user's job and instructions (design.md §1 totals, per engine). */
export const V2_HEAD_BUDGET = 9_400;
export const V2_CODEX_HEAD_BUDGET = 9_400;
export const V2_AGY_HEAD_BUDGET = 9_100;

/** Main bot v2 budgets (design.md §1 & B13): numbered routing rules add ~1.3k to <work>. */
export const V2_MAIN_SECTION_BUDGETS = { ...V2_SECTION_BUDGETS, work: 3_700 } as const;
export const V2_MAIN_BUDGET = 10_400;

/** Maintainer v2 budgets (design.md §1 & B14): direct editor route & library pointers add to <work>; build-first/shelf/visual-tool steps live in botling-maintainer skill. */
export const V2_MAINTAINER_SECTION_BUDGETS = { ...V2_SECTION_BUDGETS, work: 3_500, actions: 1_500 } as const;
export const V2_MAINTAINER_BUDGET = 10_400;

/**
 * The size of each section of a v2 worker text, in characters (design.md §1: worker budgets).
 * `bot` is the fixed facts only (user's job, project instructions, or agent definition come on top). `state` is 0 (omitted).
 */
// 2026-11-21: reply 900 → 950 and the Claude worker total 2,200 → 2,250 for one sentence (findings to relay go in the final message, not a .md file).
// 2026-12-16: work 900 → 1,250, the Claude worker total 2,250 → 2,650 and Codex/Antigravity 4,000 → 4,450 for the wait hand-back (a long wait goes back to the coordinator's watch).
export const V2_WORKER_SECTION_BUDGETS = { role: 400, invariants: 600, reply: 950, work: 1_250, state: 0, actions: 300, engine: 600, bot: 800 } as const;
/** Total v2 character budgets for M6 worker and specialized contexts (design.md §1 totals). */
export const V2_CLAUDE_WORKER_BUDGET = 2_650;
export const V2_CODEX_WORKER_BUDGET = 4_450;
export const V2_AGY_WORKER_BUDGET = 4_450;
export const V2_EDITOR_BUDGET = 6_000;
export const V2_SUMMARIZER_BUDGET = 1_500;
