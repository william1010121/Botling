// Core v5 rows → the v3 contract's views (pure: no I/O, no clock). The id rules (plan §3.5):
//   project            → its own id (Core v5 ids are a subset of v3 `BotId`)
//   message            → String(v5 id)
//   a turn's reply     → `r.<user message id>` while it streams (the landed reply row keeps that id: aliased in sync.ts)
//   a turn             → `t.<user message id>`
//   an approval card   → `ap.<approval id>`, a `role: "bot"` line with buttons (approve) or an answer box (reply)
import { MESSAGE_TEXT_LIMIT, type BotView, type ChoiceView, type MessageView, type StepView } from "../../contract";
import type { PilotApproval, PilotMessage, PilotProject } from "../../contract/pilot";
import { botName } from "../../core/projects";

export type HeadEngine = "claude" | "codex" | "agy";

const CONTRACT_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const POSITIVE = /^[1-9]\d{0,15}$/;

export const replyViewId = (messageId: number): string => `r.${messageId}`;
export const turnViewId = (messageId: number): string => `t.${messageId}`;

/** `ap.<id>`, or null when the approval's id would not fit a contract id (it is then left out, never truncated into another id). */
export function approvalViewId(id: string): string | null {
  const view = `ap.${id}`;
  return CONTRACT_ID.test(view) ? view : null;
}

export function approvalIdOf(viewId: string): string | null {
  return viewId.startsWith("ap.") && viewId.length > 3 ? viewId.slice(3) : null;
}

function positive(text: string): number | null {
  if (!POSITIVE.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

/** The user message id a turn id (`t.<n>`) names; null for anything else. */
export function turnMessageOf(turnId: string): number | null {
  return turnId.startsWith("t.") ? positive(turnId.slice(2)) : null;
}

/** The v5 message id a plain view id names (`"42"`); null for synthetic lines (`r.`, `ap.`, `fe-p-`). */
export function numericIdOf(viewId: string): number | null {
  return positive(viewId);
}

/** One clean line (control characters and newlines folded to spaces), for step titles. */
export function oneLine(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
}

export interface BotState {
  working: boolean;
  approvals: number;
  subagents: number;
  unread: number;
  lastActivity: string | null;
  heads: HeadEngine[];
}

export function botView(project: PilotProject, state: BotState): BotView {
  const maintainer = project.role === "maintainer";
  const main = project.role === "main";
  return {
    id: project.id,
    // The name as v3 keeps a bot's (one line, no quotes or @, at most 40 characters).
    name: botName(project.name) || project.id,
    // Maintainer is a manager with the flag, as v3 core sends it (core/maintainer.ts).
    role: main ? "main" : "manager",
    ...(maintainer ? { maintainer: true as const } : {}),
    avatar: main ? "circle" : maintainer ? "diamond" : "square",
    folder: (project.cwd ?? "").slice(0, 4_000),
    phase: state.working ? "awake" : "asleep",
    working: state.working,
    approvals: state.approvals,
    unread: state.unread,
    subagents: state.subagents,
    problem: null,
    heads: state.heads.length ? state.heads : ["claude"],
    job: null,
    subagentRows: [],
    lastActivity: state.lastActivity,
  };
}

const TEXT_MAX = MESSAGE_TEXT_LIMIT * 4;

export function messageView(message: PilotMessage, id: string, time: string): MessageView {
  const role = message.role === "user" ? "user" : message.role === "worker" ? "relay" : "bot";
  return {
    id, role, text: message.text.slice(0, TEXT_MAX), time,
    ...(role === "bot" ? { state: "done" as const } : {}),
  };
}

/** The streaming reply line of a turn (`r.<mid>`), before its row lands. */
export function replyLine(messageId: number, text: string, time: string): MessageView {
  return { id: replyViewId(messageId), role: "bot", text: text.slice(0, TEXT_MAX), time, turnId: turnViewId(messageId), state: "streaming" };
}

export const ALLOW_INDEX = 0;
export const DENY_INDEX = 1;
const APPROVE_CHOICES: ChoiceView[] = [
  { label: "Allow", detail: null, recommended: false, action: "allowOnce" },
  { label: "Deny", detail: null, recommended: false, action: "deny" },
];

/** How an approval was answered, when this window answered it (so the card shows the answer after it closes). */
export type ApprovalOutcome = { index: number } | { text: string } | { elsewhere: true };

export function approvalView(approval: PilotApproval, id: string, time: string, outcome?: ApprovalOutcome): MessageView {
  const answered = outcome === undefined ? {}
    : "index" in outcome ? { chosen: outcome.index }
      : "text" in outcome ? { answer: outcome.text.slice(0, 4_000) }
        : { answer: "Answered elsewhere" };
  const text = approval.prompt.slice(0, TEXT_MAX);
  if (approval.kind === "approve") {
    return {
      id, role: "bot", text, time, choices: APPROVE_CHOICES,
      approval: { tool: oneLine(approval.prompt.split("\n")[0] ?? "", 200) || "approval", expires: null },
      ...answered,
    };
  }
  // A reply card: no buttons, the chat page's "Other" line is the answer box (Web/src/message-body.ts fallbackChoices).
  return { id, role: "bot", text, time, choices: [], ...answered };
}

/** The steps a turn shows while Core v5 tells only the tool running now: each earlier tool kept, done. */
export function nextSteps(steps: StepView[], messageId: number, tool: string | undefined): StepView[] {
  const last = steps.at(-1);
  if (last && !last.done && last.tool === (tool ?? null)) return steps;
  if (!tool && steps.every((step) => step.done)) return steps;
  const settled = steps.map((step) => (step.done ? step : { ...step, done: true }));
  if (!tool) return settled;
  const name = oneLine(tool, 200);
  return [...settled, {
    id: `s.${messageId}.${settled.length + 1}`, kind: "tool" as const, tool: name, title: name,
    detail: null, output: null, failed: false, done: false,
  }].slice(-500);
}
