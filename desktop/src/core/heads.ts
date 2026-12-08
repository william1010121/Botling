// A bot's heads (Claude, Codex, or both in one chat) and the hand-offs between them, ported from
// the Swift app's Heads.swift and Conductor.swift. Pure bookkeeping: bot.ts says what happened,
// the conductor says what to do (work for a head, a line in the chat, the rounds line).
//
// Stored in bot.json's `heads` key. Older files may also contain `limits`, which is ignored.
import { handBackEmpty, handBackReply, handedToYou, otherHeadReplied, otherHeadWords, ruleAsNote, userWroteToOther } from "./prompt-arch/notes";
import { randomUUID } from "node:crypto";
import { characterCount, characterPrefix } from "./briefing";

export type Engine = "claude" | "codex" | "agy";
export type AnswerTarget = Engine | "both";
export const ENGINES: Engine[] = ["claude", "codex", "agy"];
export const displayName = (engine: Engine) => (engine === "agy" ? "Antigravity" : engine === "claude" ? "Claude" : "Codex");
export const isEngine = (value: unknown): value is Engine => value === "claude" || value === "codex" || value === "agy";
export const otherHead = (engine: Engine, heads?: Heads): Engine => heads?.engines.find(candidate => candidate !== engine) ?? (engine === "claude" ? "codex" : "claude");

export interface Heads {
  /** Claude first; never empty. */
  engines: Engine[];
  /** The bot's own primary recipient; null: it has no choice and follows the app's default (`resolvePrimary`). */
  answerWith: AnswerTarget | null;
  handoffs: boolean;
  /** The Codex model (`model/list`'s id); null: Codex's own default. */
  codexModel: string | null;
}

export function makeHeads(engines: Engine[], answerWith: AnswerTarget | null = "both", rest: Partial<Omit<Heads, "engines" | "answerWith">> = {}): Heads {
  const kept = ENGINES.filter(engine => engines.includes(engine));
  const heads: Heads = { engines: kept.length ? kept : ["claude"], answerWith, handoffs: rest.handoffs ?? true, codexModel: rest.codexModel ?? null };
  heads.answerWith = answerWith === null ? null : fitted(heads, answerWith);
  return heads;
}

export const singleHead = (engine: Engine): Heads => makeHeads([engine], engine);
export const hasTwo = (heads: Heads) => heads.engines.length > 1;

/** Only a single primary recipient can be picked. */
export function targets(heads: Heads): Engine[] {
  return [...heads.engines];
}

/** `target`, or the nearest one this bot has: its own choice, then `fallback` (the app's default), then its first engine. */
export function fitted(heads: Heads, target: AnswerTarget, fallback: Engine | null = null): Engine {
  if (isEngine(target) && heads.engines.includes(target)) return target;
  return resolvePrimary(heads, fallback);
}

/** The primary recipient: the bot's own choice > the app's default > the bot's first engine; always an engine the bot has. */
export function resolvePrimary(heads: Heads, appDefault: Engine | null): Engine {
  if (isEngine(heads.answerWith) && heads.engines.includes(heads.answerWith)) return heads.answerWith;
  if (appDefault && heads.engines.includes(appDefault)) return appDefault;
  return heads.engines[0]!;
}

/** Legacy Both requests resolve to one saved primary, never a broadcast. */
export function headsFor(heads: Heads, target: AnswerTarget): Engine[] {
  return [fitted(heads, target)];
}

/** `HeadsSettings(from:)`: bot.json's `heads`, read as text, so an unknown value leaves the rest readable. */
export function readHeads(value: unknown, engine: unknown): Heads {
  const single = singleHead(isEngine(engine) ? engine : "claude");
  if (!value || typeof value !== "object" || Array.isArray(value)) return single;
  const raw = value as Record<string, unknown>;
  const engines = Array.isArray(raw.engines) ? raw.engines.filter(isEngine) : [];
  // No `answerWith` at all: the bot has no choice of its own. A legacy "both" becomes its engine.
  const target = raw.answerWith === undefined || raw.answerWith === null ? null
    : isEngine(raw.answerWith) ? raw.answerWith : isEngine(engine) && engines.includes(engine) ? engine : engines[0] ?? single.answerWith;
  return makeHeads(engines, target, {
    handoffs: typeof raw.handoffs === "boolean" ? raw.handoffs : true,
    codexModel: typeof raw.codexModel === "string" ? raw.codexModel : null,
  });
}

export function headsJSON(heads: Heads): Record<string, unknown> {
  return {
    engines: heads.engines, ...(heads.answerWith ? { answerWith: heads.answerWith } : {}), handoffs: heads.handoffs,
    ...(heads.codexModel ? { codexModel: heads.codexModel } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// HeadTags: <handoff to="codex" kind="review" decision="UUID">what to do</handoff>

export type HandoffKind = "task" | "review" | "discuss";
export interface Handoff { to: Engine; kind: HandoffKind; task: string; decisionId: string | null }

const UUID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
/** Swift's `trimmingCharacters(in: .whitespacesAndNewlines)`. */
const trim = (text: string) => text.replace(/^[\s\u0085\u2028\u2029]+|[\s\u0085\u2028\u2029]+$/gu, "");

/** `HeadTags.parse`: the first hand-off tag in `text`, and the text without it. */
export function parseHeadTags(text: string): { body: string; handoff: Handoff | null } {
  const match = /<handoff\b([^>]*)>([\s\S]*?)<\/handoff>/.exec(text);
  if (!match) return { body: trim(text), handoff: null };
  const attributes = match[1]!;
  const attribute = (name: string) => new RegExp(`${name}\\s*=\\s*"([^"]*)"`).exec(attributes)?.[1] ?? null;
  const body = text.slice(0, match.index) + text.slice(match.index + match[0].length);
  const task = trim(match[2]!);
  const to = attribute("to")?.toLowerCase();
  let handoff: Handoff | null = null;
  if (isEngine(to) && task) {
    const kind = attribute("kind")?.toLowerCase();
    const decision = attribute("decision");
    handoff = {
      to, task,
      kind: kind === "review" || kind === "discuss" || kind === "task" ? kind : "task",
      decisionId: decision && UUID_RE.test(decision) ? decision.toUpperCase() : null,
    };
  }
  return { body: trim(body), handoff };
}

// ---------------------------------------------------------------------------------------------
// What one head is told about the other (Bot.swift)

export const wordsNote = (head: Engine, words: string) => otherHeadWords(displayName(head), words);

export function saidNote(head: Engine, text: string, steps: { kind: string; title: string }[] = []): string {
  const did = steps.filter((step) => step.kind === "tool").slice(0, 8).map((step) => step.title);
  const extra = did.length ? `\n(${displayName(head)} did: ${did.join("; ")})` : "";
  return otherHeadReplied(displayName(head), text, extra);
}

export const forOtherNote = (named: Engine, said: string) => userWroteToOther(displayName(named), said);

/** `Bot.asNote`: a rule of the system prompt ("- …") as a note from the app. */
export const asNote = (rule: string) => ruleAsNote(rule.replace(/^[- ]+|[- ]+$/g, ""));

// ---------------------------------------------------------------------------------------------
// The conductor

export interface RoundsProgress { kind: "discussion" | "review" | "handoff"; round: number }
export function roundsText(progress: RoundsProgress): string {
  return progress.kind === "discussion" ? `Round ${progress.round}`
    : progress.kind === "review" ? `Review round ${progress.round}`
    : `Hand-off ${progress.round}`;
}

export interface HandoffRecord {
  id: string;
  /** All hops descended from one assignment share it (Stop stops the chain). */
  chainId: string;
  from: Engine;
  to: Engine;
  kind: HandoffKind;
  task: string;
  origin: string | null;
  message: number;
  round: number;
  state: "running" | "waiting" | "done" | "stopped";
  lines: { who: Engine; text: string }[];
}
export const isActive = (record: HandoffRecord) => record.state === "running" || record.state === "waiting";

export type ConductorAction =
  | { type: "ask"; head: Engine; text: string; handoffId: string | null }
  /** A divider in the chat; `archive`: the whole line for the chat archive when the chat shows less (a hand-off's first line). */
  | { type: "line"; text: string; archive?: string }
  | { type: "progress"; progress: RoundsProgress | null };

const RECORD_LIMIT = 12;

/** `Conductor.excerpt`: one line, at most `limit` characters. */
export function excerpt(text: string, limit: number): string {
  const line = text.split(/[\n\r\u000B\u000C\u0085\u2028\u2029]+/).map((part) => part.replace(/^[ \t]+|[ \t]+$/g, "")).filter(Boolean).join(" ");
  return characterCount(line) > limit ? `${characterPrefix(line, limit)}…` : line;
}
const firstLine = (text: string) => text.split(/[\n\r\u000B\u000C\u0085\u2028\u2029]/).find((part) => part.length) ?? text;

export function handedNote(from: Engine, handoff: Pick<Handoff, "kind" | "task">): string {
  const what = handoff.kind === "task" ? "hands you this" : handoff.kind === "review" ? "asks you to review this" : "wants your view on this";
  return handedToYou(displayName(from), what, handoff.task);
}
export function handBackNote(from: Engine, reply: string): string {
  if (!reply) return handBackEmpty(displayName(from));
  return handBackReply(displayName(from), reply);
}
export class Conductor {
  private counts: Partial<Record<HandoffKind, number>> = {};
  private total = 0;
  private stopped = false;
  records: HandoffRecord[] = [];
  private pendingRecords: Partial<Record<Engine, string[]>> = {};
  private origin: string | null = null;
  private messageCount = 0;

  constructor(public settings: Heads) {}

  userMessage(text?: string): ConductorAction[] {
    this.messageCount += 1;
    const cut = text === undefined ? null : excerpt(text, 280);
    this.origin = cut ? cut : null;
    this.records = this.records.filter(isActive);
    this.counts = {};
    this.total = 0;
    this.stopped = false;
    return [];
  }

  /** "Stop now": no more hand-offs for this message. */
  stopAll(): ConductorAction[] {
    if (!this.records.some(isActive)) return [];
    for (const record of this.records) if (isActive(record)) record.state = "stopped";
    this.pendingRecords = {};
    this.stopped = true;
    return [{ type: "progress", progress: null }, { type: "line", text: "Stopped by you" }];
  }

  /** Stops the selected assignment's chain. */
  stop(id: string): ConductorAction[] {
    const record = this.records.find((candidate) => candidate.id === id && isActive(candidate));
    if (!record) return [];
    const chain = record.chainId;
    for (const other of this.records) {
      if (other.chainId === chain && isActive(other)) {
        other.state = "stopped";
        this.removeReturnRoute(other.id, other.to);
      }
    }
    return [{ type: "progress", progress: this.remainingProgress() }, { type: "line", text: "Stopped by you" }];
  }

  /** Close the assignment for an interrupted turn without stopping its other active hops. */
  interrupt(id: string): ConductorAction[] {
    const record = this.records.find(candidate => candidate.id === id && isActive(candidate));
    if (!record) return [];
    record.state = "stopped";
    this.removeReturnRoute(id, record.to);
    return [{ type: "progress", progress: this.remainingProgress() }];
  }

  private remainingProgress(): RoundsProgress | null {
    const record = this.records.findLast(isActive);
    if (!record) return null;
    return { kind: record.kind === "task" ? "handoff" : record.kind === "review" ? "review" : "discussion", round: record.round };
  }

  private removeReturnRoute(id: string, head: Engine) {
    const position = this.pendingRecords[head]?.indexOf(id) ?? -1;
    if (position < 0) return;
    this.pendingRecords[head]!.splice(position, 1);
  }

  /** A head's reply was shown. `handed`: its turn did work the other head handed it. */
  replied(head: Engine, text: string, handoff: Handoff | null, handed: boolean, handoffId: string | null = null): ConductorAction[] {
    if (handoffId && !this.records.some((record) => record.id === handoffId && isActive(record))) return [];
    const out: ConductorAction[] = [];
    for (const record of this.records) {
      if (handed && record.from === head && record.state === "waiting" && (!handoffId || record.id === handoffId)) {
        record.state = "done";
        if (text) record.lines.push({ who: head, text });
      }
    }
    if (handed) {
      const id = handoffId ?? this.pendingRecords[head]?.at(-1) ?? null;
      const record = id ? this.records.find((candidate) => candidate.id === id && candidate.to === head && candidate.state === "running") : undefined;
      if (record) {
        this.removeReturnRoute(record.id, head);
        record.state = "waiting";
        if (text) record.lines.push({ who: head, text });
        out.push({ type: "ask", head: record.from, text: handBackNote(head, text), handoffId: record.id });
      }
    }
    if (!this.stopped && handoff && handoff.to !== head && (this.settings.handoffs || !this.settings.engines.includes(handoff.to))) {
      const chain = handoffId ? this.records.find((record) => record.id === handoffId)?.chainId ?? null : null;
      out.push(...this.handOff(head, handoff, chain));
    } else {
      // Delivery can fail synchronously and publish its own progress update.
      out.unshift({ type: "progress", progress: this.remainingProgress() });
    }
    return out;
  }

  private handOff(from: Engine, handoff: Handoff, chainId: string | null): ConductorAction[] {
    this.counts[handoff.kind] = (this.counts[handoff.kind] ?? 0) + 1;
    this.total += 1;
    const progress: RoundsProgress = handoff.kind === "task" ? { kind: "handoff", round: this.total }
      : handoff.kind === "review" ? { kind: "review", round: this.counts.review ?? 1 }
      : { kind: "discussion", round: this.counts.discuss ?? 1 };
    const id = randomUUID().toUpperCase();
    const record: HandoffRecord = {
      id, chainId: chainId ?? id, from, to: handoff.to, kind: handoff.kind, task: handoff.task, origin: this.origin, message: this.messageCount,
      round: progress.round, state: "running", lines: [{ who: from, text: handoff.task }],
    };
    this.records.push(record);
    while (this.records.length > RECORD_LIMIT) {
      const ended = this.records.findIndex((candidate) => !isActive(candidate));
      if (ended < 0) break;
      this.records.splice(ended, 1);
    }
    (this.pendingRecords[handoff.to] ??= []).push(id);
    return [
      { type: "line", text: `${displayName(from)} → ${displayName(handoff.to)}: ${firstLine(handoff.task)}`,
        ...(firstLine(handoff.task) !== handoff.task.trim() ? { archive: `${displayName(from)} → ${displayName(handoff.to)}: ${handoff.task.trim()}` } : {}) },
      { type: "progress", progress },
      { type: "ask", head: handoff.to, text: handedNote(from, handoff), handoffId: id },
    ];
  }
}
