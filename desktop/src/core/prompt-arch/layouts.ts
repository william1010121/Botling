// The v2 section layouts (prompt architecture M8, design.md §1, §2): the sole layout across every Botling system text.
// Sections appear in their fixed schema order (`role`, `invariants`, `reply`, `work`, `state`, `actions`, `engine`, `bot`);
// a section whose fragments all return false for `when` is omitted.
import type { SectionId } from "./types";

export type V2SectionLayout = readonly { section: SectionId; fragments: readonly string[] }[];

/** The v2 layout for every head context (projectHead, ownBot, subBot, mainBot, maintainer) across Claude, Codex, and Antigravity. */
export const V2_SECTIONS: V2SectionLayout = [
  { section: "role", fragments: ["v2.role"] },
  { section: "invariants", fragments: ["v2.invariants"] },
  { section: "reply", fragments: [
    "v2.reply-shapes", "v2.reply-shapes-blocks", "v2.reply-shapes-plain", "v2.reply-card", "v2.reply-blocks", "v2.reply-main",
    "v2.reply-shapes-codex", "v2.reply-blocks-codex", "v2.reply-show",
    "v2.reply-shapes-agy",
    "v2.reply-choices",
    "v2.reply-examples", "v2.reply-examples-blocks", "v2.reply-examples-plain", "v2.reply-examples-codex", "v2.reply-examples-agy",
    "v2.reply-form", "v2.reply-slot",
  ] },
  { section: "work", fragments: [
    "v2.work-main-routing", "v2.work-maintainer",
    "v2.work-delegation", "v2.work-native", "v2.work-on-request", "v2.work-codex", "v2.work-agy", "v2.work-agy-direct", "v2.work-rules",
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
  { section: "bot", fragments: ["v2.bot", "v2.bot-plugin-sub", "v2.bot-job", "v2.bot-instructions-file", "v2.bot-instructions", "v2.bot-skills"] },
];

/** The v2 layout for app-managed Codex execution workers (M6/M8, design.md §2.1): `<state>` is omitted. */
export const V2_CODEX_WORKER_SECTIONS: V2SectionLayout = [
  { section: "role", fragments: ["v2.worker.codex.role"] },
  { section: "invariants", fragments: ["v2.worker.invariants", "v2.worker.exec.invariants"] },
  { section: "reply", fragments: ["v2.worker.exec.reply", "v2.worker.exec.slot"] },
  { section: "work", fragments: ["v2.worker.exec.work"] },
  { section: "actions", fragments: ["v2.worker.notify"] },
  { section: "engine", fragments: ["v2.worker.codex.engine", "v2.worker.codex.spec-denied"] },
  { section: "bot", fragments: ["v2.worker.exec.bot", "v2.worker.exec.job", "v2.worker.exec.instructions"] },
];

/** The v2 layout for app-managed Antigravity execution workers (M6/M8, design.md §2.1): `<state>` is omitted. */
export const V2_AGY_WORKER_SECTIONS: V2SectionLayout = [
  { section: "role", fragments: ["v2.worker.agy.role"] },
  { section: "invariants", fragments: ["v2.worker.invariants", "v2.worker.exec.invariants"] },
  { section: "reply", fragments: ["v2.worker.exec.reply", "v2.worker.exec.slot"] },
  { section: "work", fragments: ["v2.worker.exec.work"] },
  { section: "actions", fragments: ["v2.worker.notify"] },
  { section: "engine", fragments: ["v2.worker.agy.engine"] },
  { section: "bot", fragments: ["v2.worker.exec.bot", "v2.worker.exec.job", "v2.worker.exec.instructions"] },
];
