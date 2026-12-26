// A bot's subagents (the Agent tool's), followed from claude's stream as the Swift `TraceBook`
// does (Trace.swift): what each was sent to do, its tool calls and words (lines with its
// `parent_tool_use_id`), how it ended and what it handed back. A subagent sent to the background ends
// only with its `task_notification`.
//
// What is kept: the records (no steps) in the index subagents.json, and each one's steps appended to
// its own file (store/subagent-store.ts). `steps` here is only the recent tail of the current run, kept
// so a tool's result can find its call; the whole history is read from disk when a subagent is opened.
// Every step and run boundary goes to `sink`, which the store appends.

// Dates are Swift dates (seconds since 2001); keys 2.0 does not know are kept on each record.
import { cleanLine, rowProgress } from "./live-sources/progress";
import type { ProgressReading } from "./worker-core/progress-check";
import { rowPromptPreview, type SatelliteHostView, type WaitingOnView } from "../contract";
import { addSample, readTotals, type RequestEvent, type SpeedTotals } from "./token-speed";
import type { Launch } from "./agent/stream";
import { characterPrefix } from "./briefing";
import { isWorkerType } from "./agent/workers";
import { isEngine } from "./heads";
import { fromSwiftDate, toSwiftDate, type StepRecord } from "./store/records";
import type { SubagentLine } from "./store/subagent-store";
import { z } from "zod";
import { anyNumber } from "./any-number";

export type SubagentStatus = "running" | "completed" | "failed" | "stopped";

/** A row for the left column / "Settled" (the contract's SubagentRowView). */
export interface SubagentRow extends Pick<import("../contract").SubagentRowView, "workerEngine" | "workerModel"> { waitingOn?: WaitingOnView; outputTokens?: number | null; id: string; title: string; status: SubagentStatus; head: "claude" | "codex" | "agy" | null; startedAt: number; endedAt: number | null; unsettledAt: number | null; settled: boolean; prompt: string; group?: { id: string; title: string } }

export { LISTED_AFTER_ENDING_MS, LISTED_AT_MOST, listedRows, settledRows } from "../contract";

export interface SubagentRuntime {
  engine?: "claude" | "codex" | "agy" | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
}

export interface SubagentExecution {
  run: number;
  /** The ledger's restart segment. Absent on the first segment and in older records. */
  segment?: number;
  ownerSessionId: string | null;
  threadId: string | null;
  turnId: string | null;
}

export interface PreviousRunEnd { status: SubagentStatus; result: string }

/** Swift's absolute output counters: malformed/missing is unknown, never parent usage. */
export function reportedOutputTokens(subagent: SubagentRecord): number | null {
  const counters = subagent.outputTokenCounters;
  if (!counters || typeof counters !== "object" || Array.isArray(counters)) return null;
  const values = Object.values(counters);
  if (!values.length || values.some((value) => typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)) return null;
  const total = (values as number[]).reduce((sum, value) => sum + value, 0);
  return Number.isSafeInteger(total) ? total : null;
}

/** Only the stream's own message/thread counters can be summed across records.
 * Overlapping ownership excludes the entire record: never add a parent inclusive total to a child.
 * No counter identifiers or content cross the renderer boundary. */
export function exclusiveOutputTokens(records: SubagentRecord[]): ReadonlyMap<SubagentRecord, number | null> {
  const owners = new Map<string, SubagentRecord | null>();
  const keys = new Map<SubagentRecord, string[]>();
  for (const record of records) {
    const counters = record.outputTokenCounters;
    const list = reportedOutputTokens(record) === null ? [] : Object.keys(counters as object);
    keys.set(record, list);
    for (const key of list) owners.set(key, owners.has(key) && owners.get(key) !== record ? null : record);
  }
  return new Map(records.map(record => {
    const list = keys.get(record)!;
    const exclusive = list.length > 0 && list.every(key => /^(thread|message):.+/.test(key) && owners.get(key) === record);
    return [record, exclusive ? reportedOutputTokens(record) : null];
  }));
}

export interface RowNotes {
  check?: { routine: string; command: string; line?: string; progress?: import("../contract/waits").WaitProgress };
  progress?: ProgressReading;
  described?: { step: string; words: string };
}

export interface SubagentWait { routine: string; label: string; until: number; lastCheck?: number; broken?: boolean }

/** A row's wait as the views show it. */
export function waitView(subagent: SubagentRecord): { wait?: import("../contract").WorkerWaitView } {
  const wait = subagent.wait;
  const label = z.string().safeParse(wait?.label).data;
  if (subagent.status === "running" || !wait || label === undefined || !Number.isFinite(wait.until)) return {};
  const checked = anyNumber.safeParse(wait.lastCheck).data;
  return { wait: { label: label.slice(0, 200), until: fromSwiftDate(wait.until), lastCheck: checked !== undefined ? fromSwiftDate(checked) : null, ...(wait.broken ? { broken: true } : {}) } };
}

export interface SubagentRecord {
  id: string;
  description: string;
  type?: string;
  prompt: string;
  status: SubagentStatus;
  background: boolean;
  startedAt: number;
  endedAt?: number;
  /** The tail of the current run (not the history: see the file's header). */
  steps: StepRecord[];
  /** The current run's tool/Agent calls and all its steps, counted as they come (`steps` is only a tail). */
  toolCount?: number;
  stepCount?: number;
  /** How many earlier runs it has (their steps are before a "run" line in its file). */
  runs?: number;
  result?: string;
  parentID?: string;
  name?: string;
  agentID?: string;
  providerCallIDs?: string[];
  model?: string;
  execution?: SubagentExecution;
  runStartedAt?: number;
  /** The app waits for its job (app_wait): the ledger's wait, with the routine's last check (Swift dates). */
  wait?: SubagentWait;
  /** Running token-speed sums of its finished requests (token-speed.ts); absent: none timed. */
  speed?: SpeedTotals;
  /** The job its coordinator named it for (app_handoff's `group`). */
  group?: string;
  /** The coordinator's turn that started it, and that turn's words in short (the job of workers handed off together). */
  turnId?: string;
  turnTitle?: string;
  [key: string]: unknown;
}

/** `TraceBook.subagentTools`. */
export const SUBAGENT_TOOLS = new Set(["Agent", "Task"]);
/** `TraceBook.keptSubagents`: the newest ended ones kept; running ones always stay. */
const KEPT = 40;
const STATUSES = new Set<SubagentStatus>(["running", "completed", "failed", "stopped"]);

/** `TaskEnd`: claude's words for how a task ended. */
function ended(status: string): SubagentStatus {
  const word = status.toLowerCase();
  if (word === "completed" || word === "done") return "completed";
  if (word === "failed" || word === "error") return "failed";
  return "stopped";
}

/** What a subagent is for, from its call (`subagentDescribed`): the description's first line, else the prompt's, ≤ 60 characters. */
function describe(input: Record<string, unknown>): string {
  const firstLine = (text: string) => text.split(/[\n\r\u2028\u2029]+/).find((line) => line.length > 0) ?? "";
  const about = typeof input.description === "string" ? input.description.trim() : "";
  const said = about ? firstLine(about) : typeof input.prompt === "string" ? firstLine(input.prompt) : "";
  return [...said].length > 60 ? `${characterPrefix(said, 60)}…` : said;
}

/** The job a row is listed under: the name its bot gave, else the turn that handed it off (`SubagentRowView.group`). */
export function jobOf(subagent: Pick<SubagentRecord, "group" | "turnId" | "turnTitle">): { group?: { id: string; title: string } } {
  const named = typeof subagent.group === "string" ? subagent.group.trim() : "";
  if (named) return { group: { id: `g:${named.toLowerCase()}`.slice(0, 300), title: named.slice(0, 200) } };
  if (typeof subagent.turnId === "string" && subagent.turnId) {
    return { group: { id: `t:${subagent.turnId}`.slice(0, 300), title: (typeof subagent.turnTitle === "string" ? subagent.turnTitle : "").slice(0, 200) } };
  }
  return {};
}

/**
 * Whether it is settled: settled since its current run began. A run that starts after it was settled (a follow-up)
 * brings it back; `started` clears the mark, and a record an older build kept settled across a new run reads as not.
 */
export function isSettled(subagent: Pick<SubagentRecord, "runStartedAt"> & { dismissedAt?: unknown }): boolean {
  if (typeof subagent.dismissedAt !== "number") return false;
  return !(typeof subagent.runStartedAt === "number" && subagent.runStartedAt > subagent.dismissedAt);
}

export function readSubagent(value: unknown): SubagentRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== "string" || typeof raw.startedAt !== "number") return null;
  const record: SubagentRecord = {
    ...raw,
    id: raw.id,
    description: typeof raw.description === "string" ? raw.description : "",
    prompt: typeof raw.prompt === "string" ? raw.prompt : "",
    status: STATUSES.has(raw.status as SubagentStatus) ? (raw.status as SubagentStatus) : "stopped",
    background: raw.background === true,
    startedAt: raw.startedAt,
    steps: Array.isArray(raw.steps) ? (raw.steps as StepRecord[]).filter((step) => step && typeof step.id === "string") : [],
  };
  if(Array.isArray(raw.providerCallIDs))record.providerCallIDs=raw.providerCallIDs.filter((id):id is string=>typeof id==="string").slice(-20);
  else delete record.providerCallIDs;
  const execution = readExecution(raw.execution);
  if (execution) record.execution = execution;
  else delete record.execution;
  delete record.previousRuns;
  return record;
}

export function readExecution(value: unknown): SubagentExecution | undefined {
  if (!value || typeof value !== "object") return;
  const raw = value as Record<string, unknown>;
  if (typeof raw.run !== "number" || !Number.isSafeInteger(raw.run) || raw.run < 1) return;
  const text = (key: string) => typeof raw[key] === "string" ? (raw[key] as string).slice(0, 200) : null;
  const segment = typeof raw.segment === "number" && Number.isSafeInteger(raw.segment) && raw.segment > 0 ? raw.segment : undefined;
  return { run: raw.run, ...(segment === undefined ? {} : { segment }), ownerSessionId: text("ownerSessionId"), threadId: text("threadId"), turnId: text("turnId") };
}

/** Its tool calls so far (`Subagent.toolCount`). */
export const toolCount = (subagent: SubagentRecord) => subagent.toolCount ?? subagent.steps.filter((step) => step.kind === "tool" || step.kind === "subagent").length;

export class SubagentBook {
  /** Where each step and run boundary goes to be appended to the subagent's file. */
  sink: ((id: string, line: SubagentLine) => void) | null = null;
  /** The current run's last steps of a subagent loaded without them (set by the bot). */
  loadSteps: ((id: string) => StepRecord[]) | null = null;
  /** R16: a satellite worker's host badge, read now (set by the bot; absent or undefined: a worker on this machine). */
  satelliteOf?: (id: string) => SatelliteHostView | undefined;
  /** R16: a satellite's state may have changed (its satellite adapter tells it): the bot draws those badges again. */
  satelliteChanged?: (satelliteId: string) => void;
  private readonly hydrated = new WeakSet<SubagentRecord>();
  /** What each running worker's undelivered words wait for (`waitingOn`). */
  private readonly waits = new Map<string, WaitingOnView & { outputFile?: string }>();
  /**
   * An app-managed worker's status/endedAt/result are the worker ledger's projection (`project`), not its end notices
   * (shared-core spec 3.5). Off until the bot projects the ledger (S4b).
   */
  workerProjection = false;
  /** For the waiting pane, kept in memory only: what each one's app_wait check and app_progress last said, and its latest Bash call's description. */
  private readonly notes = new Map<string, RowNotes>();

  constructor(public list: SubagentRecord[] = [], private retained: () => ReadonlySet<string> = () => new Set()) {}

  /** Its recent steps, read from disk the first time a record loaded from the index is changed. */
  private live(record: SubagentRecord): StepRecord[] {
    if (!this.hydrated.has(record)) {
      this.hydrated.add(record);
      if (!record.steps.length && (record.stepCount ?? 0) > 0 && this.loadSteps) record.steps = this.loadSteps(record.id);
    }
    return record.steps;
  }

  private push(record: SubagentRecord, step: StepRecord) {
    const steps = this.live(record);
    steps.push(step);
    record.stepCount = (record.stepCount ?? 0) + 1;
    if (step.kind === "tool" || step.kind === "subagent") record.toolCount = (record.toolCount ?? 0) + 1;
    if (steps.length > 1_000) steps.splice(0, steps.length - 500);
    this.sink?.(record.id, { k: "step", step });
  }

  private patch(record: SubagentRecord, id: string, set: Partial<StepRecord>): StepRecord | undefined {
    const step = this.live(record).findLast((candidate) => candidate.id === id);
    if (!step) return undefined;
    Object.assign(step, set);
    this.sink?.(record.id, { k: "patch", id, set });
    return step;
  }

  private create(record: SubagentRecord) {
    this.hydrated.add(record);
    this.list.push(record);
  }

  get(id: string) { return this.list.find((subagent) => subagent.id === id || subagent.providerCallIDs?.includes(id)); }
  /** By its call's id, or by the agentId/name claude reaches it by. */
  private resolve(id: string) { return this.get(id) ?? this.list.findLast((subagent) => subagent.agentID === id || subagent.name === id); }
  get running() { return this.list.filter((subagent) => subagent.status === "running"); }

  /** A tool call: a step of the subagent it is in (`parent`), and a new subagent if it is an Agent call. True when the list changed. */
  toolUse(item: { id: string; tool: string; title: string; detail: string; parent: string | null; input: Record<string, unknown> }, now = toSwiftDate()): boolean {
    const isSubagent = SUBAGENT_TOOLS.has(item.tool);
    let changed = false;
    if (item.parent) {
      const owner = this.get(item.parent);
      if (owner) {
        this.push(owner, { id: item.id, kind: isSubagent ? "subagent" : "tool", tool: item.tool, title: item.title, detail: item.detail, failed: false, done: false });
        const about = item.tool === "Bash" && typeof item.input.description === "string" ? cleanLine(item.input.description) : "";
        if (about) this.note(owner.id).described = { step: item.id, words: about };
        changed = true;
      }
    }
    if (!isSubagent || this.get(item.id)) return changed;
    const record: SubagentRecord = {
      id: item.id, description: describe(item.input), prompt: typeof item.input.prompt === "string" ? item.input.prompt : item.detail,
      status: "running", background: item.input.run_in_background === true, startedAt: now, steps: [],
    };
    if (typeof item.input.subagent_type === "string" && item.input.subagent_type) record.type = item.input.subagent_type;
    if (item.parent) record.parentID = item.parent;
    if (typeof item.input.name === "string" && item.input.name) record.name = item.input.name;
    if (typeof item.input.model === "string" && item.input.model) record.model = item.input.model;
    this.create(record);
    this.trim();
    return true;
  }

  /** A call's result: its step in the subagent it is in; for an Agent call that did not go to the background, its end. */
  toolResult(item: { id: string; output: string; failed: boolean; parent: string | null; launch: Launch | null }, now = toSwiftDate()): boolean {
    let changed = false;
    const subagent = this.get(item.id);
    if (subagent && !subagent.agentID) {
      const agentId = item.launch?.agentId ?? /agentId: ([A-Za-z0-9_-]+)/.exec(item.output)?.[1];
      if (agentId) { subagent.agentID = agentId; changed = true; }
    }
    if (item.parent) {
      const owner = this.get(item.parent);
      if (owner && this.patch(owner, item.id, { output: item.output, failed: item.failed, done: true })) changed = true;
    }
    if (!subagent || subagent.status !== "running") return changed;
    if (subagent.background || item.launch?.background || item.output.startsWith("Async agent launched")) {
      if (!subagent.background) { subagent.background = true; changed = true; }
      return changed;
    }
    this.end(subagent, item.failed ? "failed" : "completed", item.output, now);
    return true;
  }

  text(parent: string, text: string): boolean {
    const owner = this.get(parent);
    const words = text.trim();
    if (!owner || !words) return false;
    this.push(owner, { id: `${parent}:text:${owner.stepCount ?? 0}`, kind: "text", title: words, failed: false, done: true });
    return true;
  }

  /** Words put into the worker's run under way (a steer): one `message` step, from whom it came, in order with its work. */
  said(parent: string, text: string, from: string, now = toSwiftDate()): boolean {
    const owner = this.get(parent);
    const words = text.trim();
    if (!owner || !words) return false;
    this.push(owner, { id: `${parent}:said:${owner.stepCount ?? 0}`, kind: "message", title: words, from, failed: false, done: true, at: now });
    return true;
  }

  /**
   * A subagent's run started (`job`: the job a new one is for, see `SubagentRecord.group`/`turnId`; an existing one
   * keeps the job it had).
   */
  started(item: { id: string; description: string; type: string | null; prompt: string; background: boolean; agentID?: string; execution?: SubagentExecution; previousRunEnd?: PreviousRunEnd;
    group?: string },
    now = toSwiftDate(), job?: { turnId: string; title: string; group?: string }): boolean {
    const existing = this.get(item.id) ?? (item.agentID ? this.resolve(item.agentID) : undefined);
    if (existing) {
      const previous = existing.execution;
      const execution = item.execution;
      const sameRun = execution?.run === previous?.run;
      const segment = execution?.segment ?? 0;
      const previousSegment = previous?.segment ?? 0;
      // Ignore stale starts and terminal replays. A restart resume advances the segment of the same run.
      if (execution && previous && (execution.run < previous.run
        || (sameRun && (segment < previousSegment || (segment === previousSegment && existing.status !== "running"))))) return false;
      const advanced = execution && previous && (execution.run > previous.run || (sameRun && segment > previousSegment));
      if(item.agentID)existing.agentID=item.agentID;
      if(item.id!==existing.id)existing.providerCallIDs=[...new Set([...(existing.providerCallIDs??[]),item.id])].slice(-20);
      if (existing.status !== "running" || advanced) {
        this.reportedModels.delete(existing);
        this.sink?.(existing.id, { k: "run", run: {
          execution: existing.execution, prompt: existing.prompt, status: item.previousRunEnd?.status ?? existing.status,
          startedAt: existing.runStartedAt ?? existing.startedAt, endedAt: item.previousRunEnd ? now : existing.endedAt, result: item.previousRunEnd?.result ?? existing.result,
        } });
        existing.runs = (existing.runs ?? 0) + 1;
        existing.steps = [];
        existing.stepCount = 0;
        existing.toolCount = 0;
        this.hydrated.add(existing);
        existing.runStartedAt = now;
        // Settled was for the execution that ended. A new run or resume is listed again.
        delete existing.dismissedAt;
        delete existing.result;
        delete existing.endedAt;
      }
      if (existing.status !== "running") { existing.status = "running"; delete existing.endedAt; }
      if (item.description) existing.description = item.description;
      if (item.prompt) existing.prompt = item.prompt;
      if (item.type) existing.type = item.type;
      if (item.group) existing.group = item.group;
      existing.background = item.background;
      if (item.execution) existing.execution = item.execution;
      return true;
    }
    const record: SubagentRecord = { id: item.id, description: item.description, prompt: item.prompt, status: "running", background: item.background, startedAt: now, steps: [] };
    if (item.type) record.type = item.type;
    if (item.agentID) record.agentID = item.agentID;
    if (item.execution) record.execution = item.execution;
    if (item.execution) record.runStartedAt = now;
    if (item.group) record.group = item.group;
    if (job) { record.turnId = job.turnId; record.turnTitle = job.title; if (job.group && !record.group) record.group = job.group; }
    this.create(record);
    this.trim();
    return true;
  }

  execution(id: string, execution: SubagentExecution): boolean {
    const child = this.get(id);
    if (!child || (child.execution && child.execution.run > execution.run)) return false;
    // Adapters fill in the thread/turn after opening. The opening event owns the segment.
    const segment = child.execution?.run === execution.run ? child.execution.segment : undefined;
    child.execution = segment === undefined ? execution : { ...execution, segment };
    return true;
  }

  // The stored model can be merely an Agent input. Keep proof from a runtime event for
  // this run only. An older index alone cannot attest which model actually ran.
  private readonly reportedModels = new WeakMap<SubagentRecord, { engine: SubagentRuntime["engine"]; model: string }>();

  /** Presentation metadata changes no status or task ownership. */
  runtime(id: string, runtime: SubagentRuntime, model?: string): boolean {
    const child = this.resolve(id);
    if (!child) return false;
    const evidence = this.reportedModels.get(child);
    const changed = JSON.stringify(child.runtime) !== JSON.stringify(runtime) || (!!model && (child.model !== model || evidence?.model !== model));
    if (model && runtime.engine) this.reportedModels.set(child, { engine: runtime.engine, model });
    else if (evidence?.engine !== runtime.engine) this.reportedModels.delete(child);
    child.runtime = runtime;
    if (model) child.model = model;
    return changed;
  }

  /** What its run's undelivered words wait for (null: nothing). Kept in memory only: a restart starts a new process. */
  waitingOn(id: string, on: (WaitingOnView & { outputFile?: string }) | null): boolean {
    const child = this.resolve(id);
    if (!child) return false;
    const before = this.waits.get(child.id) ?? null;
    if (JSON.stringify(before) === JSON.stringify(on)) return false;
    if (on) this.waits.set(child.id, on); else this.waits.delete(child.id);
    return true;
  }

  /** What it waits for, while it is running. */
  waitOf(subagent: SubagentRecord): WaitingOnView | null {
    const on = subagent.status === "running" ? this.waits.get(subagent.id) : undefined;
    if (!on) return null;
    const { outputFile: _file, ...view } = on;
    return view;
  }

  /** The output file of what it waits for, when its engine reported one. */
  waitOutputOf(subagent: SubagentRecord): string | undefined {
    return subagent.status === "running" ? this.waits.get(subagent.id)?.outputFile : undefined;
  }

  private note(id: string): RowNotes {
    let note = this.notes.get(id);
    if (!note) this.notes.set(id, note = {});
    return note;
  }

  notesOf(id: string): Readonly<RowNotes> | undefined { return this.notes.get(id); }

  /** Its app_wait check ran (`broken`: it could not). */
  checked(id: string, check: { routine: string; command: string; output: string; broken: boolean }): void {
    this.note(id).check = { routine: check.routine, command: cleanLine(check.command), ...(check.broken ? {} : rowProgress(check.output)) };
  }

  progressed(id: string, reading: ProgressReading | null): void {
    if (reading) this.note(id).progress = reading;
    else delete this.note(id).progress;
  }

  /** A finished request of this child, into its running token-speed sums (see token-speed.ts). */
  speed(id: string, request: RequestEvent): boolean {
    const child = this.resolve(id);
    if (!child) return false;
    const before = readTotals(child.speed);
    const after = addSample(before, request.sample, request.estimated === true);
    if (after.timed === (before?.timed ?? 0)) return false;
    child.speed = after;
    return true;
  }

  output(id: string, counter: string, tokens: number): boolean {
    const child = this.resolve(id);
    if (!child || !counter || !Number.isSafeInteger(tokens) || tokens < 0) return false;
    const previous = child.outputTokenCounters;
    const counters = previous && typeof previous === "object" && !Array.isArray(previous) ? previous as Record<string, unknown> : {};
    const before = counters[counter];
    if (typeof before === "number" && before >= tokens) return false;
    child.outputTokenCounters = { ...counters, [counter]: tokens };
    return true;
  }

  /** Its notification: the end, and what it handed back. Returns the subagent when this ended it. */
  ended(item: { id: string; status: string; summary: string | null }, now = toSwiftDate()): SubagentRecord | null {
    const subagent = this.resolve(item.id);
    if (!subagent || subagent.status !== "running") return null;
    if (this.projected(subagent)) return null;
    this.end(subagent, ended(item.status), item.summary ?? subagent.result, now);
    return subagent;
  }

  /**
   * A worker's status, end and result as its ledger record says (worker-core status.ts `subagentStatus`), whatever it
   * said before: no first-writer-wins. `endedAt` null on an end: the end it has, else now; `result` null keeps its last
   * report. Returns the record when it changed.
   */
  project(id: string, view: { status: SubagentStatus; endedAt: number | null; result: string | null }, now = toSwiftDate()): SubagentRecord | null {
    const subagent = this.resolve(id);
    if (!subagent || !isWorkerType(subagent.type)) return null;
    const endedAt = view.status === "running" ? undefined : view.endedAt ?? subagent.endedAt ?? now;
    const result = view.result ?? subagent.result;
    if (subagent.status === view.status && subagent.endedAt === endedAt && subagent.result === result) return null;
    subagent.status = view.status;
    if (endedAt === undefined) delete subagent.endedAt;
    else subagent.endedAt = endedAt;
    if (result !== undefined) subagent.result = result;
    if (view.status !== "running") this.trim();
    return subagent;
  }

  private end(subagent: SubagentRecord, status: SubagentStatus, result: string | undefined, now: number) {
    subagent.status = status;
    subagent.endedAt = now;
    if (result !== undefined) subagent.result = result;
    // The call that started it, in the subagent that sent it.
    if (subagent.parentID) {
      const parent = this.get(subagent.parentID);
      if (parent) this.patch(parent, subagent.id, { done: true, failed: status === "failed" });
    }
    this.trim();
  }

  /**
   * Settles it (`TraceBook.settle`): its row leaves the left column for "Settled" in the right panel; it
   * does not stop it. `false` brings it back (an ended one stays listed for 10 minutes from now). 1.x keeps
   * the time as `dismissedAt`. True when it changed.
   */
  settle(id: string, settled: boolean, now = toSwiftDate()): boolean {
    const subagent = this.list.findLast((candidate) => candidate.id === id);
    if (!subagent) return false;
    if (settled === isSettled(subagent)) return false;
    if (settled) subagent.dismissedAt = now;
    else { delete subagent.dismissedAt; subagent.unsettledAt = now; }
    return true;
  }

  /** Retained parent identities only; a missing parent stays missing, never becomes the bot. */
  delegationRows(head: "claude" | "codex" | null, exclusive = exclusiveOutputTokens(this.list)): import("../contract").DelegationRowView[] {
    return this.list.slice(-500).map(child => ({
      id: child.id.slice(0, 200), parentId: child.parentID?.slice(0, 200) ?? null,
      head, title: child.description.slice(0, 400), status: child.status,
      outputTokens: reportedOutputTokens(child), attributableOutputTokens: exclusive.get(child) ?? null, startedAt: fromSwiftDate(child.startedAt),
      endedAt: typeof child.endedAt === "number" ? fromSwiftDate(child.endedAt) : null,
    }));
  }

  /** Runtime reports are independent of the owning head. An Agent call alone can carry only a requested model. */
  private runtimeRow(record: SubagentRecord): Pick<SubagentRow, "workerEngine" | "workerModel"> {
    const runtime = record.runtime;
    if (!runtime || typeof runtime !== "object" || !Object.hasOwn(runtime, "engine") || !("engine" in runtime)) return {};
    const engine = runtime.engine;
    if (!isEngine(engine)) return {};
    const evidence = this.reportedModels.get(record);
    const model = evidence?.engine === engine && evidence.model === record.model ? evidence.model.trim() : "";
    return { workerEngine: engine, ...(model && model.length <= 200 ? { workerModel: model } : {}) };
  }

  /** The rows the left column and "Settled" draw: the ones the bot sent itself (not a subagent's own). */
  rows(head: "claude" | "codex" | "agy" | null): SubagentRow[] {
    return this.list.filter((subagent) => !subagent.parentID).map((subagent) => ({
      id: subagent.id.slice(0, 200),
      title: subagent.description.slice(0, 400),
      status: subagent.status,
      head,
      ...this.runtimeRow(subagent),
      outputTokens: reportedOutputTokens(subagent),
      startedAt: fromSwiftDate(subagent.startedAt),
      endedAt: typeof subagent.endedAt === "number" ? fromSwiftDate(subagent.endedAt) : null,
      unsettledAt: typeof subagent.unsettledAt === "number" ? fromSwiftDate(subagent.unsettledAt) : null,
      settled: isSettled(subagent),
      prompt: rowPromptPreview(subagent.prompt),
      ...jobOf(subagent),
      ...(this.waitOf(subagent) ? { waitingOn: this.waitOf(subagent)! } : {}),
      ...waitView(subagent),
    }));
  }

  /** A subagent by its call's id, or by the agentId/name claude reaches it by. */
  find(id: string) { return this.resolve(id); }

  /** Whether its status is the worker ledger's projection (`project`), which nothing else here changes. */
  private projected(subagent: SubagentRecord) { return this.workerProjection && isWorkerType(subagent.type); }

  /** Marks one subagent still at work as stopped (the sub-bot hand-off's forced end). True when it changed. */
  stopOne(id: string, now = toSwiftDate()): boolean {
    const subagent = this.resolve(id);
    if (!subagent || subagent.status !== "running" || this.projected(subagent)) return false;
    this.end(subagent, "stopped", undefined, now);
    return true;
  }

  /**
   * Its process went away: every one still at work stopped with it (`TraceBook.stopRunning`). A projected worker is its
   * ledger's (`keep`: the ones to leave, by default every projected worker).
   */
  stopRunning(now = toSwiftDate(), keep: (subagent: SubagentRecord) => boolean = (subagent) => this.projected(subagent)): boolean {
    let changed = false;
    for (const subagent of this.list) {
      if (subagent.status !== "running" || keep(subagent)) continue;
      subagent.status = "stopped";
      subagent.endedAt = now;
      changed = true;
    }
    return changed;
  }

  private trim() {
    const retained = this.retained();
    const done = this.list.filter((subagent) => subagent.status !== "running" && !retained.has(subagent.id));
    if (done.length <= KEPT) return;
    const drop = new Set(done.slice(0, done.length - KEPT).map((subagent) => subagent.id));
    this.list = this.list.filter((subagent) => !drop.has(subagent.id));
  }
}
