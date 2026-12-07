// Core v5 rows → the v3 contract's views (pure: no I/O, no clock). The id rules (plan §3.5):
//   project            → its own id (Core v5 ids are a subset of v3 `BotId`)
//   message            → String(v5 id)
//   a turn's reply     → `r.<user message id>` while it streams (the landed reply row keeps that id: aliased in sync.ts)
//   a turn             → `t.<user message id>`
//   an approval card   → `ap.<approval id>`, a `role: "bot"` line with buttons (approve) or an answer box (reply)
import {
  MESSAGE_TEXT_LIMIT, type BotView, type ChoiceView, type DisplayView, type MessageView, type RoutineView, type StepView,
  type SubagentRowView, type SubagentView,
} from "../../contract";
import { attachmentURL } from "../../contract/attachment-url";
import type {
  PilotApproval, PilotAttachment, PilotMessage, PilotMessageMeta, PilotProject, PilotRoutineRow, PilotStep,
} from "../../contract/pilot";
import { isUtf8 } from "node:buffer";
import { botName } from "../../core/projects";
import { CronSchedule, routineTitle } from "../../core/routines";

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

/** A Core v5 time (ms since 1970) as ISO-8601; null when it has none or it is not a real time. */
export function isoTime(ms: number | null | undefined): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export interface BotState {
  working: boolean;
  approvals: number;
  subagents: number;
  unread: number;
  lastActivity: string | null;
  heads: HeadEngine[];
}

export function botView(project: PilotProject, state: BotState, rows: SubagentRowView[] = []): BotView {
  const maintainer = project.role === "maintainer";
  const main = project.role === "main";
  return {
    id: project.id,
    // The name as v3 keeps a bot's (one line, no quotes or @, at most 40 characters).
    name: botName(project.name) || project.id,
    // Maintainer is a manager with the flag, as v3 core sends it (core/maintainer.ts).
    role: main ? "main" : project.parentId ? "bot" : "manager",
    ...(project.parentId && { parent: project.parentId }),
    ...(project.subBotKind === "discussion" && { ephemeral: true as const }),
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
    job: project.subBotKind === "workflow" ? "Workflow history" : null,
    subagentRows: rows,
    lastActivity: state.lastActivity,
  };
}

const TEXT_MAX = MESSAGE_TEXT_LIMIT * 4;

/** What a line shows besides its own row: its files, and the line it answers (as the chat knows it). */
export interface LineContext {
  botId: string;
  files?: readonly PilotAttachment[];
  /** The view id and text of the line `meta.replyTo` names, when this chat has it. */
  replied?: (v5Id: number) => { id: string; text: string } | null;
  /** Its `html_render` cards (`html-renders.ts`), drawn after its text. */
  displays?: readonly DisplayView[];
}

export function messageView(message: PilotMessage, id: string, time: string, context?: LineContext): MessageView {
  const role = message.role === "user" ? "user" : message.role === "worker" ? "relay" : "bot";
  const steps = role === "bot" && message.steps?.length ? message.steps.map(stepView) : [];
  const files = context ? (context.files ?? []).map((file) => attachmentView(context.botId, file)) : [];
  return {
    id, role, text: message.text.slice(0, TEXT_MAX), time,
    ...(role === "bot" ? { state: "done" as const } : {}),
    ...(steps.length ? { steps: steps.slice(-500) } : {}),
    ...(files.length ? { attachments: files.slice(0, 50) } : {}),
    ...(context?.displays?.length ? { displays: context.displays.slice(0, 20) } : {}),
    ...metaFields(message.meta, context),
  };
}

/** Reactions, the line answered and a question's buttons, from a message's metadata. */
export function metaFields(meta: PilotMessageMeta | undefined, context?: LineContext): Partial<MessageView> {
  if (!meta) return {};
  const fields: Partial<MessageView> = {};
  const reactions = meta.reactions?.value ?? [];
  if (reactions.length) fields.reactions = reactions.slice(0, 60).map((reaction) => ({ emoji: reaction.emoji, actor: reaction.actor }));
  const target = meta.replyTo?.value;
  if (typeof target === "number") {
    const line = context?.replied?.(target) ?? null;
    fields.replyTo = line?.id ?? String(target);
    fields.replyPreview = line ? line.text.slice(0, 2_000) : null;
  }
  const choices = meta.choices?.value;
  if (choices) {
    fields.choices = choices.options.map((option) => ({ label: option.label, detail: option.detail ?? null, recommended: false, action: null }));
    fields.chosen = choices.chosen ?? null;
    if (choices.answer != null) fields.answer = choices.answer;
  }
  return fields;
}

/** A file of a line: the chat origin asks this client for it by `v5:<message id>/<position>` (`attachment.file`). */
export type AttachmentView = NonNullable<MessageView["attachments"]>[number];

export function attachmentView(botId: string, file: PilotAttachment): AttachmentView {
  return { name: file.name.slice(0, 400), kind: fileKind(file.name, file.mimeType), url: attachmentURL(botId, fileRef(file.messageId, file.id)) };
}

export const fileRef = (messageId: number, position: number): string => `v5:${messageId}/${position}`;

/** The message id and position an `attachment.file` ref names (`v5:<id>/<position>`); null for anything else. */
export function fileRefOf(ref: string): { messageId: number; position: number } | null {
  const match = /^v5:([1-9]\d{0,15})\/(0|[1-9]\d{0,15})$/.exec(ref);
  if (!match) return null;
  const messageId = Number(match[1]);
  const position = Number(match[2]);
  return Number.isSafeInteger(messageId) && Number.isSafeInteger(position) ? { messageId, position } : null;
}

const IMAGE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

/** The content type of a file by its name (pictures and PDF); null when the name does not say. */
export function typeByName(name: string): string | null {
  const ext = /\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1]?.toLowerCase() ?? "";
  if (Object.hasOwn(IMAGE_TYPES, ext)) return IMAGE_TYPES[ext]!;
  return ext === "pdf" ? "application/pdf" : null;
}

const UNSAFE_NAME = /[/\\"\u0000-\u001f\u007f]/gu;

/** A file name Core v5 takes: one line, no slash, backslash or quote, at most 255 characters. */
export function cleanFileName(name: string): string {
  const clean = [...name.replace(UNSAFE_NAME, "_").trim()].slice(0, 255).join("");
  return clean && clean !== "." && clean !== ".." ? clean : "file";
}

/** The type Core v5 is asked to keep a file as: a picture or PDF by its name, else UTF-8 text; null for anything else. */
export function uploadType(name: string, bytes: Buffer): string | null {
  return typeByName(name) ?? (!bytes.includes(0) && isUtf8(bytes) ? "text/plain" : null);
}

export function fileKind(name: string, mimeType?: string | null): "image" | "file" {
  const type = mimeType ?? typeByName(name) ?? "";
  return /^image\/(png|jpeg|gif|webp)$/.test(type) ? "image" : "file";
}

/** One tool call as v3 shows it in a turn's activity line. */
export function stepView(step: PilotStep): StepView {
  const name = oneLine(step.name, 200) || "tool";
  return {
    id: step.id.slice(0, 200), kind: "tool", tool: name, title: name,
    detail: step.detail ? step.detail.slice(0, 10_000) : null, output: null,
    failed: step.status === "failed", done: step.status !== "running",
  };
}

/** A turn's steps after a live frame: changed ones replaced by id (new ones last), removed ones gone. */
export function mergeSteps(steps: readonly StepView[], changed: readonly PilotStep[] = [], removed: readonly string[] = []): StepView[] {
  const gone = new Set(removed);
  const next = steps.filter((step) => !gone.has(step.id));
  for (const step of changed) {
    const view = stepView(step);
    const at = next.findIndex((existing) => existing.id === view.id);
    if (at >= 0) next[at] = view;
    else next.push(view);
  }
  return next.slice(-500);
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

/** A Core v5 worker as this window knows it: from the snapshots it was seen in (Core v5 lists only queued and running ones). */
export interface WorkerState {
  id: string;
  task: string;
  status: "running" | "completed" | "failed" | "stopped";
  engine: HeadEngine | null;
  model: string | null;
  startedAt: number;
  endedAt: number | null;
  tool: string | null;
  text: string;
  report: string | null;
  settled: boolean;
}

export const workerTitle = (task: string): string => oneLine(task.split("\n")[0] ?? "", 400) || "Worker";

export function workerRow(worker: WorkerState, move = false): SubagentRowView {
  return {
    id: worker.id, title: workerTitle(worker.task), status: worker.status, head: worker.engine,
    startedAt: worker.startedAt, endedAt: worker.endedAt, unsettledAt: null, settled: worker.settled,
    prompt: worker.task.slice(0, 200),
    ...(move && worker.status === "running" && { agentId: worker.id, movable: { ok: true, reason: null } }),
  };
}

export function workerView(worker: WorkerState, owner: string): SubagentView {
  const tool = worker.tool ? oneLine(worker.tool, 200) : null;
  const steps: StepView[] = tool && worker.status === "running"
    ? [{ id: `w.${worker.id}.tool`, kind: "tool", tool, title: tool, detail: null, output: null, failed: false, done: false }] : [];
  const result = worker.report ?? (worker.text ? worker.text : null);
  return {
    id: worker.id, title: workerTitle(worker.task), owner, status: worker.status, type: null, model: worker.model ? worker.model.slice(0, 200) : null,
    engine: worker.engine, prompt: worker.task.slice(0, 20_000), steps, result: result ? result.slice(-20_000) : null,
    startedAt: isoTime(worker.startedAt) ?? new Date(0).toISOString(), endedAt: isoTime(worker.endedAt),
  };
}

const ROUTINE_STATUS: Record<PilotRoutineRow["status"], string> = {
  active: "pending", paused: "paused", cancelled: "cancelled", pending_delivery: "due", fired: "fired", delivery_uncertain: "delivery_uncertain",
};

/** The last run of a watch routine (from its history): when, and whether its command passed. */
export interface WatchRun { at: number; passed: boolean | null }

/** A Core v5 routine as v3's Routines list shows it (a watch is a recurring routine with its `watch` line, as in v3). */
export function routineView(row: PilotRoutineRow, now: number, watchRun?: WatchRun | null): RoutineView {
  const schedule = row.kind === "once" ? row.at ?? "" : CronSchedule.parse(row.cron ?? "")?.description ?? row.cron ?? "";
  let next: string | null = null;
  if (row.status === "active") {
    next = row.kind === "once" ? row.at : isoTime(CronSchedule.parse(row.cron ?? "")?.nextTime(now, row.timezone) ?? null);
  }
  const lastRun = isoTime(row.kind === "watch" ? watchRun?.at ?? null : row.lastDue ?? null);
  const lastResult = !lastRun ? null : row.kind !== "watch" ? "sent" as const
    : watchRun?.passed === true ? "ok" as const : watchRun?.passed === false ? "failed" as const : null;
  return {
    id: row.id, kind: row.kind === "once" ? "once" : "recurring", task: row.task.slice(0, 2_000), title: routineTitle(row.task).slice(0, 400),
    schedule: schedule.slice(0, 400), cron: row.kind === "once" ? null : (row.cron ?? "").slice(0, 400) || null,
    timezone: row.timezone.slice(0, 100), status: ROUTINE_STATUS[row.status], next, lastRun, lastResult,
    ...(row.kind === "watch" ? { watch: {
      command: (row.command ?? "").slice(0, 2_000), state: !watchRun ? "never" as const : watchRun.passed === false ? "failing" as const : "ok" as const,
      lastRun: isoTime(watchRun?.at ?? null), exit: null, timedOut: false,
    } } : {}),
  };
}

/** A one-time routine's time as Core v5 takes it (ISO-8601 with seconds and an offset); null when it is not a time. */
export function routineTime(at: string | undefined): string | null {
  const ms = at === undefined ? Number.NaN : Date.parse(at);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

