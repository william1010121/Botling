// 在跑: what is running for each matter (one request of the user's), kept up by the app without any model turn, and the
// one wake-up when it is over. A matter is a job of the worker rows (`group`: `g:<name>` or `t:<turn>`); the workers are
// read from the rows, and only what the app cannot know otherwise is kept here (<storeDir>/running.json): the long runs
// the bot registered and the step to do after them. Runs are read through core/live-sources, under its once-per-host
// approval. A run may instead name a script under .bot/card-scripts/ that the app runs for it, once the user allowed it, and
// a card (pane-cards.ts) the pane shows under it. All of it rests while ticket mode is off.
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { liveApprovalCommand, parseLiveSource, type LiveReading } from "../../contract/live-source";
import type { PaneCard, RunningMatter, RunningRow } from "../../contract/tickets";
import type { Bot } from "../bot";
import type { Engine } from "../heads";
import { LiveSources } from "../live-sources/service";
import { reportOwed } from "../worker-core/status";
import { cleanLine, readProgress, tailLines } from "../live-sources/progress";
import { writeFileAtomic } from "../durable/atomic";
import { cardScriptCommand } from "../worker-cards";
import { attachedCard, filesRevision, paneCard, PinnedCard } from "./pane-cards";
import { runningNote } from "../prompt-arch/notes";
import { stateFile } from "../state-file";
import { newId } from "../store/records";
import type { Turn } from "./types";

/** How often a run is read while no pane shows it. */
export const SLOW_READ_MS = 10 * 60_000;
/** How long after its last run a script runs again while a pane shows it. */
export const SCRIPT_MS = 30_000;
const SCRIPT_LIMIT = 200;
/** A run whose output has not changed for this long has stalled. */
export const STALL_MS = 30 * 60_000;
/** A run at 100% with no more output for this long is over (without a DONE line): an epoch's bar is often full through a long evaluation. */
export const QUIET_DONE_MS = STALL_MS;
const RUN_LIMIT = 20;
const NEXT_LIMIT = 300;

const Run = z.object({
  id: z.string(), matter: z.string(), title: z.string(), name: z.string(), source: z.string().optional(), engine: z.enum(["claude", "codex", "agy"]),
  state: z.enum(["running", "done", "failed"]), startedAt: z.number(), endedAt: z.number().optional(),
  /** Over because its full bar went quiet: later output, before the bot was told, brings it back. */
  quiet: z.boolean().optional(),
  /** The output as last seen and since when it has been that. */
  seen: z.object({ mark: z.string(), at: z.number() }),
  readAt: z.number().optional(),
  current: z.number().nullable().optional(), total: z.number().nullable().optional(), percent: z.number().nullable().optional(),
  last: z.string().optional(),
  script: z.string().optional(), card: PinnedCard.optional(),
  problem: z.object({ kind: z.enum(["unreadable", "approve"]), note: z.string(), host: z.string().optional() }).optional(),
  /** The bot has been told (by a wake, a report turn, or because it said so itself). */
  told: z.object({ end: z.boolean().optional(), stalled: z.boolean().optional() }),
});
const Next = z.object({ matter: z.string(), title: z.string(), text: z.string(), engine: z.enum(["claude", "codex", "agy"]), at: z.number(), wokenAt: z.number().optional(),
  /** Never to be sent again by the app: its turn failed or was lost, or what it waited for was taken off the list. */
  undone: z.boolean().optional() });
const State = z.object({ runs: z.array(Run), next: z.array(Next), since: z.record(z.string(), z.number()) });
type Run = z.infer<typeof Run>;
type Next = z.infer<typeof Next>;
type State = z.infer<typeof State>;

type Followed = Pick<Turn, "done" | "matter" | "carries">;
/** The recorded step a turn was handed: the row of this matter recorded `at`. */
type Carried = NonNullable<Turn["carries"]>[number];

export type RunningHost = Readonly<Pick<Bot, "id" | "profile" | "log" | "updated" | "readOnly" | "problem" | "shuttingDown" | "cards" | "deliverTo" | "members" | "store">> & {
  readonly settings: Pick<Bot["settings"], "ticketMode">;
  readonly turn?: Followed | null;
  readonly subagentRowBook: Pick<Bot["subagentRowBook"], "subagentRows">;
  readonly routines: Pick<Bot["routines"], "reachableHead">;
};

interface Worker { id: string; title: string; status: string; wait?: string; startedAt: number; endedAt: number | null }
interface Matter { matter: string; title: string; workers: Worker[]; runs: Run[]; next?: Next }

const clip = (text: string, limit: number) => cleanLine(text, limit);
const stalled = (run: Run) => run.state === "running" && !!(run.source || run.script) && run.readAt !== undefined && run.problem?.kind !== "approve" && run.readAt - run.seen.at >= STALL_MS;
const active = (matter: Matter) => matter.workers.some(worker => worker.status === "running" || worker.wait) || matter.runs.some(run => run.state === "running");

/** Why the bot should hear of a matter now; null: nothing to tell. */
function due(matter: Matter) {
  const failed = matter.runs.filter(run => run.state === "failed" && !run.told.end);
  const stopped = matter.runs.filter(run => stalled(run) && !run.told.stalled);
  const busy = active(matter);
  const ended = busy ? [] : matter.runs.filter(run => run.state === "done" && !run.told.end);
  const next = matter.next && !matter.next.wokenAt && !matter.next.undone ? matter.next : undefined;
  return failed.length || stopped.length || ended.length || (!busy && next) ? { failed, stalled: stopped, ended, next, busy } : null;
}

export class BotRunning {
  private state: State | null = null;
  private live: LiveSources | null = null;
  private readonly reading = new Set<string>();
  /** Matters whose wake or report turn is still under way. */
  private readonly telling = new Map<string, number>();
  /** Told to a report turn its head is only now opening (Codex, Antigravity): `began` follows it. */
  private opening: { matter: string; title: string; at: number | undefined }[] = [];
  /** Steps (`matter:at`) whose turn just ended without finishing: the app's own retry of that turn may still do one. */
  private readonly lost = new Set<string>();
  private shown = "";

  constructor(private readonly bot: RunningHost, private readonly now: () => number = Date.now,
    private readonly read?: ConstructorParameters<typeof LiveSources>[0]["read"]) {}

  private get off() { return !this.bot.settings.ticketMode; }

  private reportState(id: string) {
    for (const member of this.bot.members) {
      const state = member.workers.workerViews.get(id)?.report.state;
      if (state) return state;
    }
    return undefined;
  }

  private file() {
    return stateFile<State>({ path: join(this.bot.profile.storeDir, "running.json"), schema: State, onCorrupt: "keep-and-rename", maxBytes: 256 * 1024,
      fallback: () => ({ runs: [], next: [], since: {} }) });
  }

  private load(): State {
    if (!this.state) {
      try { this.state = this.file().read(); }
      catch (error) { this.bot.log(`running.json could not be read: ${(error as Error).message}`); this.state = { runs: [], next: [], since: {} }; }
    }
    return this.state;
  }

  private save() {
    if (!this.bot.readOnly) this.file().write(this.load());
  }

  private workers(): (Worker & { matter: string; group: string })[] {
    return this.bot.subagentRowBook.subagentRows().flatMap(row => !row.group || row.subBot ? [] : [{
      matter: row.group.id, group: row.group.title || row.title, id: row.id, title: row.title, status: row.status,
      ...(row.status !== "running" && row.wait ? { wait: row.wait.label } : {}), startedAt: row.startedAt, endedAt: row.endedAt,
    }]);
  }

  /** Every matter with something running, a step waiting, or an end or failure still to be seen. */
  private matters(): Matter[] {
    const state = this.load(), workers = this.workers(), found = new Map<string, Matter>();
    const at = (matter: string, title: string) => {
      let row = found.get(matter);
      if (!row) found.set(matter, row = { matter, title, workers: [], runs: [] });
      return row;
    };
    // A failed worker stays until the bot's turn on its report has ended.
    const shown = (worker: Worker) => {
      if (worker.status === "running" || worker.wait) return true;
      const report = worker.status === "failed" ? this.reportState(worker.id) : undefined;
      return !!report && reportOwed(report);
    };
    for (const worker of workers) if (shown(worker)) at(worker.matter, worker.group);
    for (const run of state.runs) if (run.state !== "done" || !run.told.end) at(run.matter, run.title);
    for (const next of state.next) at(next.matter, next.title).next = next;
    let changed = false;
    for (const matter of found.values()) {
      matter.runs = state.runs.filter(run => run.matter === matter.matter);
      const all = workers.filter(worker => worker.matter === matter.matter);
      let since = Object.hasOwn(state.since, matter.matter) ? state.since[matter.matter]! : undefined;
      if (since === undefined) {
        since = Math.min(this.now(), ...all.filter(worker => worker.status === "running" || worker.wait).map(worker => worker.startedAt),
          ...matter.runs.map(run => run.startedAt), ...(matter.next ? [matter.next.at] : []));
        state.since[matter.matter] = since;
        changed = true;
      }
      // Its ended workers too, those that ended while this matter was going.
      matter.workers = all.filter(worker => shown(worker) || (worker.endedAt ?? 0) >= since);
    }
    // A matter that is over is forgotten: its finished runs and its start.
    const runs = state.runs.filter(run => found.has(run.matter));
    for (const key of Object.keys(state.since)) if (!found.has(key)) { delete state.since[key]; changed = true; }
    if (runs.length !== state.runs.length) { state.runs = runs; changed = true; }
    if (changed) {
      try { this.save(); } catch (error) { this.bot.log(`running.json could not be saved: ${(error as Error).message}`); }
    }
    return [...found.values()];
  }

  view(): RunningMatter[] {
    return this.matters().slice(0, 30).map(matter => ({
      matter: matter.matter.slice(0, 300), title: clip(matter.title, 200),
      rows: [
        ...matter.workers.map((worker): RunningRow => ({
          id: worker.id.slice(0, 200), kind: "worker", name: clip(worker.title, 400), startedAt: worker.startedAt,
          ...(worker.wait ? { state: "waiting", note: clip(worker.wait, 400) }
            : { state: worker.status === "completed" ? "done" : worker.status === "failed" ? "failed" : worker.status === "stopped" ? "stopped" : "running" }),
        })),
        ...matter.runs.map((run): RunningRow => ({
          id: run.id, kind: "run", name: run.name, startedAt: run.startedAt,
          state: run.state !== "running" ? run.state : run.problem ? run.problem.kind : stalled(run) ? "stalled" : "running",
          ...(run.current != null ? { current: run.current, total: run.total ?? null } : {}),
          ...(run.percent != null ? { percent: run.percent } : {}),
          ...(run.problem?.host ? { host: run.problem.host } : {}), ...(run.problem?.note ? { note: run.problem.note } : {}),
        })),
        ...(matter.next ? [this.nextRow(matter, matter.next)] : []),
      ].slice(-60),
    }));
  }

  private nextRow(matter: Matter, next: Next): RunningRow {
    const state = next.undone ? "undone" : next.wokenAt ? "running" : "waiting";
    const waits = state !== "waiting" ? "" : clip([
      ...matter.workers.filter(worker => worker.status === "running" || worker.wait).map(worker => clip(worker.title, 60)),
      ...matter.runs.filter(run => run.state === "running").map(run => clip(run.name, 60)),
    ].join(", "), 400);
    return { id: `next:${matter.matter}`.slice(0, 200), kind: "next", name: next.text, state,
      ...(state === "running" ? { startedAt: next.wokenAt! } : {}), ...(waits ? { note: waits } : {}) };
  }

  private refresh() {
    const text = JSON.stringify(this.view());
    if (text !== this.shown) { this.shown = text; this.bot.updated(); }
  }

  // ---- Reading -------------------------------------------------------------------------------------------------------

  private sources() {
    return this.live ??= new LiveSources({
      approval: (_bot, command) => this.bot.cards.commandApproval(command),
      folder: () => this.bot.profile.folder,
      now: () => this.now(),
      ...(this.read ? { read: this.read } : {}),
    });
  }

  /** Still read: running, or closed only for being quiet and not told yet. */
  private open(run: Run) { return run.state === "running" || !!run.quiet && !run.told.end; }

  private watched() { return this.load().runs.filter(run => this.open(run) && run.source).slice(0, RUN_LIMIT); }

  private scripted() { return this.load().runs.filter(run => this.open(run) && run.script).slice(0, RUN_LIMIT); }

  /** Where the app saves what a run's script printed, for the run's card to read. */
  private output(id: string) { return join(this.bot.profile.folder, ".bot", "card-scripts", "out", `${id}.json`); }

  /** Runs a run's script once, unless it is running now. What it printed is read as a source's tail is. */
  private async script(run: Run): Promise<void> {
    const command = run.script!;
    if (this.reading.has(run.id)) return;
    this.reading.add(run.id);
    try {
      const outcome = await this.bot.cards.runScript(command);
      // The mode went off, or the run was ended, dismissed or given another script meanwhile.
      if (this.off || !this.open(run) || !this.load().runs.includes(run) || run.script !== command) return;
      const none = { source: command, progress: null, error: null, readAt: this.now(), approval: null };
      // A script that says the job is over and then exits non-zero is believed: it need not stall first.
      const last = outcome?.output ? tailLines(outcome.output) : [];
      if (!outcome) {
        this.take([[run, { ...none, status: "approve", approval: { host: command, command, folder: this.bot.profile.folder } }]]);
      } else if (outcome.data === undefined && last.slice(-20).some(line => /^(DONE|FAILED)\b/.test(line.trim()))) {
        this.take([[run, { ...none, status: "ok", progress: readProgress(outcome.output!), tail: last }]]);
      } else if (outcome.data === undefined) {
        this.take([[run, { ...none, status: "error", error: outcome.error ?? "The script failed." }]]);
      } else {
        const value: unknown = JSON.parse(outcome.data);
        const text = typeof value === "string" ? value : outcome.data;
        if (text) {
          mkdirSync(join(this.output(run.id), ".."), { recursive: true });
          writeFileAtomic(this.output(run.id), outcome.data);
        }
        this.take([[run, { ...none, status: "ok", progress: readProgress(text), tail: tailLines(text) }]]);
      }
    } catch (error) {
      this.bot.log(`running: ${run.id}'s script was not run: ${(error as Error).message}`);
    } finally { this.reading.delete(run.id); }
  }

  /** The cards of the runs listed now. */
  cards(): PaneCard[] {
    if (this.off) return [];
    this.matters();
    return this.load().runs.flatMap(run => run.card ? [paneCard(run.id, run.card)] : []);
  }

  private apply(run: Run, reading: LiveReading): boolean {
    const before = JSON.stringify(run);
    if (reading.status === "approve") {
      run.problem = { kind: "approve", note: "not allowed yet", ...(reading.approval ? { host: reading.approval.host } : {}) };
    } else if (reading.status === "error") {
      run.readAt = this.now();
      run.problem = { kind: "unreadable", note: clip(reading.error ?? "could not be read", 300) };
    } else if (reading.status === "ok" && reading.readAt !== null && reading.readAt > (run.readAt ?? 0)) {
      const tail = (reading.tail ?? []).map(line => line.trim()).filter(Boolean);
      // A script may print nothing and only rewrite its card's files: those are its output too.
      const files = run.script && run.card ? `\n${filesRevision(run.card.files)}` : "";
      const mark = createHash("sha1").update(tail.slice(-20).join("\n") + files).digest("hex");
      run.readAt = reading.readAt;
      delete run.problem;
      if (mark !== run.seen.mark) {
        run.seen = { mark, at: reading.readAt };
        if (run.quiet) { run.state = "running"; delete run.endedAt; delete run.quiet; }
      }
      const progress = reading.progress;
      run.current = progress?.current ?? null;
      run.total = progress?.total ?? null;
      run.percent = progress?.percent ?? null;
      const last = tail.at(-1);
      if (last) run.last = clip(last, 160);
      const said = tail.slice(-20).findLast(line => /^(DONE|FAILED)\b/.test(line))?.startsWith("FAILED") === true ? "failed"
        : tail.slice(-20).some(line => /^DONE\b/.test(line)) ? "done"
          : /"(?:status|state)"\s*:\s*"failed"/.test(last ?? "") ? "failed"
            : /"(?:status|state)"\s*:\s*"(?:done|completed)"/.test(last ?? "") ? "done"
              : run.percent === 100 && run.readAt - run.seen.at >= QUIET_DONE_MS ? "done" : null;
      if (said && run.state === "running") {
        run.state = said;
        run.endedAt = this.now();
        // Said by the output itself (a DONE or FAILED line, a status): final.
        if (said === "done" && run.percent === 100 && !tail.slice(-20).some(line => /^DONE\b/.test(line)) && !/"(?:status|state)"/.test(last ?? "")) run.quiet = true;
      }
    }
    return JSON.stringify(run) !== before;
  }

  private take(readings: readonly (readonly [Run, LiveReading])[]) {
    let changed = false;
    // A run the bot ended or the user dismissed meanwhile is no longer in the list, or no longer running.
    for (const [run, reading] of readings) if (!this.off && this.open(run) && this.load().runs.includes(run)) changed = this.apply(run, reading) || changed;
    if (!changed) return;
    this.save();
    this.wake();
    this.refresh();
  }

  /** The pane shows the runs now: hand on what was read and keep reading for as long as it keeps asking. */
  watch() {
    if (!this.off) for (const run of this.scripted()) if (this.now() - (run.readAt ?? 0) >= SCRIPT_MS) void this.script(run);
    const runs = this.off ? [] : this.watched();
    if (!runs.length) { this.live?.unwatch("running", "pane"); return; }
    const readings = this.sources().watch("running", "pane", this.bot.id, runs.map(run => run.source!));
    this.take(runs.map((run, i) => [run, readings[i]!] as const));
  }

  /** The app's clock (every 15 s): a slow read of runs nothing has read lately, and the wake-up when one is due. */
  tick(): Promise<void> {
    if (this.off) return Promise.resolve();
    const state = this.load();
    if (!state.runs.length && !state.next.length) return Promise.resolve();
    const reads = this.watched().filter(run => !this.reading.has(run.id) && this.now() - (run.readAt ?? 0) >= SLOW_READ_MS).map(async run => {
      this.reading.add(run.id);
      try { this.take([[run, await this.sources().readNow(this.bot.id, run.source!)]]); }
      catch (error) { this.bot.log(`running: ${run.id} was not read: ${(error as Error).message}`); }
      finally { this.reading.delete(run.id); }
    });
    reads.push(...this.scripted().filter(run => this.now() - (run.readAt ?? 0) >= SLOW_READ_MS).map(run => this.script(run)));
    this.wake();
    this.refresh();
    return Promise.all(reads).then(() => {});
  }

  dispose() { this.live?.dispose(); this.live = null; }

  // ---- Waking --------------------------------------------------------------------------------------------------------

  /** A worker of this matter ended and its report is still on its way: that turn carries what is due, not a wake-up. */
  private owed(matter: Matter) {
    return matter.workers.some(worker => this.bot.members.some(member => {
      const state = member.workers.workerViews.get(worker.id)?.report.state;
      return state === "pending" || state === "dispatching";
    }));
  }

  private facts(matter: Matter, found: NonNullable<ReturnType<typeof due>>): string {
    const lines = [
      ...matter.workers.map(worker => `- worker ${clip(worker.title, 80)}: ${worker.wait ? "waiting for its job" : worker.status}`),
      ...matter.runs.map(run => `- run ${run.id} ${run.name}: ${found.stalled.includes(run) ? `no new output for ${
        Math.round((run.readAt! - run.seen.at) / 60_000)} min${run.problem ? ` (${run.problem.note})` : ""}` : run.state}${
        run.current != null && run.total != null ? `, ${run.current}/${run.total}` : ""}${run.last ? `, last line (data): ${run.last}` : ""}`),
    ];
    const what = found.failed.length ? `a run of "${matter.title}" failed` : found.stalled.length ? `a run of "${matter.title}" has stalled` : `everything running for "${matter.title}" has ended`;
    const then = found.next
      ? `The user's recorded next step: "${found.next.text}". ${found.busy ? "Other work of it still runs." : `Do it now (give its workers app_handoff group "${matter.title}"), or say why not.`}`
      : "Check the result and tell the user. When the whole matter is over, file its one conclusion.";
    return runningNote(what, then, lines.join("\n"));
  }

  /** Marks what is told, saved before it is sent: an event is told once, also over a restart. */
  private tell(matter: Matter, found: NonNullable<ReturnType<typeof due>>): { text: string; at?: number } {
    const text = this.facts(matter, found);
    for (const run of [...found.failed, ...found.ended]) run.told.end = true;
    for (const run of found.stalled) run.told.stalled = true;
    const carried = found.next && !found.busy ? found.next : undefined;
    if (carried) carried.wokenAt = this.now();
    this.save();
    return { text, ...(carried ? { at: carried.at } : {}) };
  }

  /** A turn under way was told of this matter. */
  private hold(matter: string) { this.telling.set(matter, (this.telling.get(matter) ?? 0) + 1); }
  private release(matter: string) {
    const left = (this.telling.get(matter) ?? 0) - 1;
    if (left > 0) this.telling.set(matter, left);
    else this.telling.delete(matter);
  }

  /**
   * A turn that was told. The step it carries (`at`; none while other work still ran) leaves the list once this turn
   * ends `done`; ended any other way it stays, as not done. A turn never settles a step it was not handed.
   */
  private follow(matter: string, title: string, turn: Followed, at?: number) {
    this.hold(matter);
    turn.matter ??= { id: matter, title };
    if (at !== undefined) {
      this.lost.delete(`${matter}:${at}`);
      // Kept on the turn too: the app's retry of it takes the step on (`resume`).
      if (!turn.carries?.some(step => step.matter === matter && step.at === at)) (turn.carries ??= []).push({ matter, title, at });
    }
    void turn.done.catch(() => "failed" as const).then(status => {
      this.release(matter);
      // Ended by the app going away: found again at the next start (`settle`).
      if (this.bot.shuttingDown || at === undefined) return;
      const state = this.load();
      const next = state.next.find(row => row.matter === matter && row.at === at && row.wokenAt);
      if (!next) return;
      if (status === "done") state.next = state.next.filter(row => row !== next);
      else { next.undone = true; this.lost.add(`${matter}:${at}`); }
      this.save();
      this.refresh();
    });
  }

  /** Every turn composed: the app's retry of a turn that was cut off takes that turn's step on; a message of the user's ends the wait. */
  resume(turn: Turn) {
    if (turn.origin === "user") this.lost.clear();
    else if (turn.automaticRecovery) for (const step of turn.carries ?? []) {
      if (this.lost.has(`${step.matter}:${step.at}`)) this.follow(step.matter, step.title, turn, step.at);
    }
  }

  private wake() {
    if (this.off || this.bot.readOnly || this.bot.shuttingDown || this.bot.problem || this.bot.profile.problem) return;
    this.settle();
    for (const matter of this.matters()) {
      const found = due(matter);
      if (!found || this.owed(matter)) continue;
      const engine = (found.next ?? matter.runs[0])?.engine;
      try {
        const { text, at } = this.tell(matter, found);
        this.follow(matter.matter, matter.title, this.bot.deliverTo(this.bot.routines.reachableHead(engine), text, null, { origin: "app", routine: true }), at);
      } catch (error) { this.bot.log(`running: ${matter.title} could not wake the bot: ${(error as Error).message}`); }
    }
  }

  /** A step sent to a turn that is gone (a restart, or a stop between recording and sending) is not done, and not sent again. */
  private settle() {
    const state = this.load();
    const gone = state.next.filter(next => next.wokenAt && !next.undone && !this.telling.has(next.matter));
    if (!gone.length) return;
    for (const next of gone) next.undone = true;
    this.save();
  }

  /** Tells what has come due to a report turn (`hold` takes each matter): that turn carries it, so no second wake-up. */
  private dueNote(take: (matter: Matter, at: number | undefined) => void): string | null {
    if (this.off) return null;
    const state = this.load();
    if (!state.runs.length && !state.next.length) return null;
    const told = this.matters().flatMap(matter => {
      const found = due(matter);
      if (!found) return [];
      const { text, at } = this.tell(matter, found);
      take(matter, at);
      return [text];
    });
    return told.length ? told.join("\n\n") : null;
  }

  /** What a worker report's turn is told as it is composed. */
  reportNote(turn: Turn): string | null {
    if (!turn.report) return null;
    const more = this.dueNote((matter, at) => this.follow(matter.matter, matter.title, turn, at));
    // Kept on the turn: sent again (its resume failed) it is composed again, and what was told is not due twice.
    const note = [turn.dueNote, more].filter(Boolean).join("\n\n");
    if (!note) return null;
    turn.dueNote = note;
    return note;
  }

  /** The same for a report turn a Codex or Antigravity head opens itself (config `dueNote`); `began` follows that turn. */
  headNote(): string | null {
    return this.dueNote((matter, at) => { this.hold(matter.matter); this.opening.push({ matter: matter.matter, title: matter.title, at }); });
  }

  began(turn: Followed) {
    for (const row of this.opening.splice(0)) { this.release(row.matter); this.follow(row.matter, row.title, turn, row.at); }
  }

  // ---- The bot's and the user's changes -------------------------------------------------------------------------------

  /** The matter `name` names: its id, its title, else one of that name (as app_handoff's `group` names it). */
  private matterOf(name: unknown, matters = this.matters()): { matter: string; title: string } {
    const wanted = clip(String(name ?? ""), 80);
    if (!wanted) throw new Error("matter is needed: the short name of what this belongs to (the same as your workers' group).");
    const found = matters.find(row => row.matter === wanted) ?? matters.find(row => row.title.toLowerCase() === wanted.toLowerCase());
    return found ? { matter: found.matter, title: found.title } : { matter: `g:${wanted.toLowerCase()}`, title: wanted };
  }

  private source(value: unknown): { source: string; approve?: string } {
    const source = String(value);
    const parsed = parseLiveSource(source);
    if (parsed.kind !== "ssh" || this.bot.cards.commandApproval(liveApprovalCommand(parsed.host))?.approved) return { source };
    return { source, approve: `The user has not allowed the app to read ${parsed.host} yet; the ticket-mode pane asks them.` };
  }

  private command(value: unknown): string {
    const folder = this.bot.profile.folder;
    const text = String(value).trim();
    const command = text.length <= SCRIPT_LIMIT ? cardScriptCommand(text, { scriptsDir: join(folder, ".bot", "card-scripts"), folder }) : null;
    if (!command) throw new Error(`script is python3, node, bash or sh and a file under .bot/card-scripts/, then plain arguments (no quotes, pipes or ".."), at most ${SCRIPT_LIMIT} characters.`);
    return command;
  }

  /** app_tickets `run`: registers a long run, or (with `id`) changes or ends it. */
  /** `turn`: the asking head's turn under way (a partner head has its own). */
  run(args: Record<string, unknown>, engine: Engine, turn: Followed | null | undefined = this.bot.turn): Record<string, unknown> {
    if (this.off) throw new Error("Ticket mode is off for this bot: nothing is registered.");
    const state = this.load();
    const name = args.name === undefined ? undefined : clip(String(args.name), 100);
    const source = args.source === undefined || args.source === "" ? undefined : this.source(args.source);
    const ending = args.state === undefined ? undefined : z.enum(["done", "failed"]).parse(args.state);
    const script = args.script === undefined || args.script === "" ? undefined : this.command(args.script);
    if (script && source) throw new Error("A run has a source or a script, not both.");
    const card = args.card === undefined || args.card === "" ? undefined : attachedCard(this.bot.store.directory, args.card);
    let run: Run;
    if (args.id === undefined) {
      if (!name) throw new Error("run needs a name (and matter).");
      if (state.runs.filter(row => row.state === "running").length >= RUN_LIMIT) throw new Error(`At most ${RUN_LIMIT} runs at once: end some first.`);
      const now = this.now();
      run = { id: `run-${newId().slice(0, 8).toLowerCase()}`, ...this.matterOf(args.matter), name, engine, state: "running", startedAt: now,
        ...(source ? { source: source.source } : {}), ...(script ? { script } : {}), seen: { mark: "", at: now }, told: {} };
      state.runs.push(run);
    } else {
      const found = state.runs.find(row => row.id === args.id);
      if (!found) throw new Error(`There is no run ${String(args.id)} (it may have ended and been told already).`);
      run = found;
      if (name) run.name = name;
      if (args.matter !== undefined) Object.assign(run, this.matterOf(args.matter));
      const again = { seen: { mark: "", at: this.now() }, state: "running" as const, told: {}, readAt: undefined, problem: undefined, quiet: undefined };
      if (source) Object.assign(run, { source: source.source, script: undefined, ...again });
      if (script) Object.assign(run, { script, source: undefined, ...again });
    }
    if (card) run.card = card;
    else if (args.card === "") delete run.card;
    // There before the script ever ran, so that html_render can name it as a data file.
    let output: string | undefined;
    if (script) {
      output = this.output(run.id);
      mkdirSync(join(output, ".."), { recursive: true });
      writeFileAtomic(output, "null");
    }
    let then: string | undefined;
    if (ending) {
      Object.assign(run, { state: ending, endedAt: this.now(), problem: undefined, quiet: undefined });
      run.told.end = true;
      // Said by the bot itself: its recorded step is handed back here instead of a wake-up.
      const matter = this.matters().find(row => row.matter === run.matter);
      if (matter?.next && !matter.next.wokenAt && !matter.next.undone && !active(matter)) {
        then = `The user's recorded next step: "${matter.next.text}". Do it now.`;
        // Kept until this turn ends `done`, as after a wake-up.
        if (turn) { matter.next.wokenAt = this.now(); this.follow(matter.matter, matter.title, turn, matter.next.at); }
        else state.next = state.next.filter(next => next !== matter.next);
      }
    }
    this.save();
    this.refresh();
    const approve = script && !this.bot.cards.commandApproval(script)?.approved ? "The user has not allowed this script yet; the ticket-mode pane asks them." : source?.approve;
    return { id: run.id, matter: run.title, ...(output ? { output } : {}), ...(approve ? { note: approve } : {}), ...(then ? { next: then } : {}) };
  }

  /** app_tickets `next`: what the user said to do after what is running ("" takes it back). */
  after(args: Record<string, unknown>, engine: Engine): Record<string, unknown> {
    if (this.off) throw new Error("Ticket mode is off for this bot: nothing is recorded.");
    const state = this.load(), matters = this.matters();
    const { matter, title } = this.matterOf(args.matter, matters);
    const text = clip(String(args.text ?? ""), NEXT_LIMIT);
    const running = matters.filter(active);
    if (text && !running.some(row => row.matter === matter)) {
      throw new Error(`Nothing is running for "${title}": do it now instead.${running.length ? ` Running: ${running.map(row => row.title).join(", ")}.` : " (Register a long run first with run.)"}`);
    }
    state.next = state.next.filter(next => next.matter !== matter);
    if (text) state.next.push({ matter, title, text, engine, at: this.now() });
    this.save();
    this.refresh();
    return text ? { recorded: text, matter: title, note: "The app wakes you when it has all ended, or one fails or stalls." } : { cleared: title };
  }

  /**
   * × on a row: a run stops being tracked (it is not stopped), or a recorded step leaves (workers are the worker list's own).
   * With nothing else of the matter running, its step stays listed as not done: taking a row off is not the run ending.
   */
  dismiss(row: string) {
    const state = this.load();
    const run = state.runs.find(found => found.id === row);
    state.runs = state.runs.filter(found => found !== run);
    state.next = state.next.filter(next => `next:${next.matter}`.slice(0, 200) !== row);
    const matter = run?.state === "running" ? this.matters().find(found => found.matter === run.matter) : undefined;
    if (matter?.next && !matter.next.wokenAt && !active(matter)) matter.next.undone = true;
    this.save();
    this.refresh();
  }

  /** One line per matter for the turn's note. */
  lines(): string[] {
    if (this.off) return [];
    return this.matters().slice(0, 10).map(matter => `- ${clip(matter.title, 60)}: ${[
      ...matter.workers.map(worker => `${clip(worker.title, 40)} (${worker.wait ? "waiting" : worker.status})`),
      ...matter.runs.map(run => `${run.name} (${run.id}, ${run.state}${run.percent != null ? ` ${run.percent}%` : ""})`),
      ...(matter.next ? [`then${matter.next.undone ? " (not done; only if the user asks again)" : ""}: ${matter.next.text}`] : []),
    ].join("; ")}`);
  }
}
