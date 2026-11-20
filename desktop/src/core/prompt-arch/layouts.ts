// The order each text is composed in. This is the LEGACY layout (prompt architecture M1): today's fragments in today's order, so the bytes are
// today's bytes. The v2 layout (the eight sections of design.md §2) is a different list over the same fragments (M4–M7).
// `slot.*` and `tail.*` are where the slots' lines go (fragments/slots.ts); a fragment whose `when` is false is left out.
import type { SectionId } from "./types";

/** The instructions of a Claude or Codex bot (the main bot, a project's manager, a bot with a folder of its own, a sub bot). */
export const LEGACY_SYSTEM: readonly string[] = [
  "role.who",
  // The shared rules (what the Swift app calls `style`).
  "reply.ceo-language", "reply.restate", "reply.shape", "reply.markdown", "reply.file-link", "reply.media", "actions.ask-bot", "invariants.data-not-instructions", "reply.attachments",
  "reply.results", "slot.results",
  "state.memory", "state.archive", "state.note", "slot.state",
  "reply.choices", "reply.choices-options", "reply.question-group", "invariants.permission-card", "work.background-task", "state.routines", "reply.math",
  "actions.components", "actions.show", "slot.show", "actions.component-change", "reply.blocks", "reply.card", "actions.design", "actions.source-and-plugin", "actions.site-tools", "actions.install",
  // The main bot.
  "work.main-projects", "work.main-wish", "work.main-wish-remove", "work.main-rest", "engine.codex-main-no-files",
  // Every other bot.
  "work.sub-bot", "work.relay", "bot.files", "work.delegation", "bot.instructions",
  // What the engine and the heads add.
  "engine.codex-note", "engine.codex-local-report", "work.heads", "work.delegation-policy",
  // What the desktop adds after them.
  "work.main-workers", "bot.plugin-sub-line", "bot.instructions-file", "state.routines-tail", "actions.remove-bot", "actions.agy-sub-bot-rules", "bot.agy-sub",
  "tail.show", "tail.results",
];

/** Antigravity's own, shorter instructions. */
export const LEGACY_AGY_SYSTEM: readonly string[] = [
  "role.agy", "reply.agy-brevity", "reply.agy-restate", "reply.agy-language", "bot.agy-job", "bot.agy-instructions", "work.agy-delegation", "work.agy-heads", "actions.agy-main",
  "engine.agy-runtime", "invariants.agy-permission", "invariants.agy-data", "state.memory-agy", "state.note-agy", "slot.state", "reply.agy-results", "slot.results", "reply.agy-links", "reply.agy-file-link",
  "work.main-workers", "bot.plugin-sub-line", "bot.instructions-file", "state.routines-tail", "actions.remove-bot", "actions.agy-sub-bot-rules", "bot.agy-sub",
  "tail.show", "tail.results",
];

/** What an app-managed worker (Codex's, or Antigravity's execution session) is told. */
export const LEGACY_WORKER: readonly string[] = [
  "role.worker", "worker.working-folder", "worker.job", "worker.language", "worker.read-and-follow", "worker.project-instructions-title", "worker.instructions", "worker.blank",
  "worker.ownership-title", "worker.execution", "worker.rules-lookup", "worker.validation", "worker.memory", "invariants.worker-keep-local", "slot.worker-results",
  "engine.worker-local-report", "worker.denied", "worker.report",
];

export type V2SectionLayout = readonly { section: SectionId; fragments: readonly string[] }[];

/**
 * The v2 layout (prompt architecture M4–M7, design.md §1, §2): the eight sections in their fixed order, each a list of fragment ids (fragments/v2.ts). A section whose
 * fragments all say no is left out. It writes Claude heads (project heads, bots of their own, sub bots, the main bot, and Maintainer) as well as Codex and Antigravity
 * project heads, bots of their own and sub bots; non-Claude main/Maintainer, native subagents, and `onRequest` keep the legacy layouts until M8.
 */
export const V2_SECTIONS: V2SectionLayout = [
  { section: "role", fragments: ["v2.role"] },
  { section: "invariants", fragments: ["v2.invariants"] },
  { section: "reply", fragments: [
    "v2.reply-shapes", "v2.reply-shapes-blocks", "v2.reply-card", "v2.reply-blocks", "v2.reply-main",
    "v2.reply-shapes-codex", "v2.reply-blocks-codex", "v2.reply-show-codex",
    "v2.reply-shapes-agy",
    "v2.reply-choices",
    "v2.reply-examples", "v2.reply-examples-codex", "v2.reply-examples-agy",
    "v2.reply-form", "v2.reply-slot",
  ] },
  { section: "work", fragments: [
    "v2.work-main-routing", "v2.work-maintainer",
    "v2.work-delegation", "v2.work-codex", "v2.work-agy", "v2.work-agy-direct", "v2.work-rules",
    "v2.work-heads", "v2.work-numbers",
    "v2.work-no-reply", "v2.work-no-reply-agy",
    "v2.work-blocked", "v2.work-blocked-codex", "v2.work-blocked-agy",
    "v2.work-relay", "v2.work-sub",
  ] },
  { section: "state", fragments: [
    "v2.state-memory", "v2.state-follow",
    "v2.state-archive", "v2.state-archive-delegated", "v2.state-archive-direct",
    "v2.state-note", "v2.state-routines", "v2.state-sub-bots", "v2.state-slot",
  ] },
  { section: "actions", fragments: ["v2.actions", "v2.actions-main", "v2.actions-maintainer", "v2.actions-codex", "v2.actions-agy", "v2.actions-slot"] },
  { section: "engine", fragments: ["v2.engine", "v2.engine-codex", "v2.engine-agy"] },
  { section: "bot", fragments: ["v2.bot", "v2.bot-plugin-sub", "v2.bot-job", "v2.bot-instructions-file", "v2.bot-instructions"] },
];

/** The v2 layout for app-managed Codex execution workers (M6, design.md §2.1): `<state>` is omitted. */
export const V2_CODEX_WORKER_SECTIONS: V2SectionLayout = [
  { section: "role", fragments: ["v2.worker.codex.role"] },
  { section: "invariants", fragments: ["v2.worker.invariants", "v2.worker.exec.invariants"] },
  { section: "reply", fragments: ["v2.worker.exec.reply", "v2.worker.exec.slot"] },
  { section: "work", fragments: ["v2.worker.exec.work"] },
  { section: "actions", fragments: ["v2.worker.notify"] },
  { section: "engine", fragments: ["v2.worker.codex.engine", "v2.worker.codex.spec-denied"] },
  { section: "bot", fragments: ["v2.worker.exec.bot", "v2.worker.exec.job", "v2.worker.exec.instructions"] },
];

/** The v2 layout for app-managed Antigravity execution workers (M6, design.md §2.1): `<state>` is omitted. */
export const V2_AGY_WORKER_SECTIONS: V2SectionLayout = [
  { section: "role", fragments: ["v2.worker.agy.role"] },
  { section: "invariants", fragments: ["v2.worker.invariants", "v2.worker.exec.invariants"] },
  { section: "reply", fragments: ["v2.worker.exec.reply", "v2.worker.exec.slot"] },
  { section: "work", fragments: ["v2.worker.exec.work"] },
  { section: "actions", fragments: ["v2.worker.notify"] },
  { section: "engine", fragments: ["v2.worker.agy.engine"] },
  { section: "bot", fragments: ["v2.worker.exec.bot", "v2.worker.exec.job", "v2.worker.exec.instructions"] },
];
