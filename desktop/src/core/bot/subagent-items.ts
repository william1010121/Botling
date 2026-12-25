// The subagent item half of `BotWorkers`: what a subagent's or worker's item does to the book, its row, its view and the step that sent it.
import type { SubagentRecord } from "../subagents";
import { toolCount } from "../subagents";
import { capabilitiesOf } from "../agent/capabilities";
import type { HeadItem } from "../agent/codex";
import { isWorkerType } from "../agent/workers";
import type { HostFacts } from "../agent-registry";
import { connectionErrorLine, isConnectionError } from "../network-resume";
import type { ChatRecord, StepRecord } from "../store/records";
import type { SubagentHistory } from "../store/subagent-store";
import type { WorkerLedgerRecord } from "../worker-core";
import { subagentView } from "./view-functions";
import { BotWorkerBridge } from "./worker-bridge";

export abstract class BotSubagentItems extends BotWorkerBridge {
  abstract workerViews: Map<string, WorkerLedgerRecord>;
  abstract managedTaskHandoffs: Map<string, string>;
  abstract cutOffByNetwork: Set<string>;
  abstract hostFacts(): HostFacts;
  abstract jobOfTurn(): { turnId: string; title: string; group?: string } | undefined;
  abstract linkCallInWork(workerId: string, run?: number, interruptedRun?: number): void;
  abstract resumeRunOf(id: string): number | null;

  /** Subagent bookkeeping (subagents.json). True when the item was the subagent's own (not the turn's). */
  onSubagentItem(item: HeadItem): boolean {
    switch (item.kind) {
      case "toolUse":
        if (this.subagents.toolUse(item)) this.host.subagentChanged(this.subagents.get(item.parent ?? item.id));
        return item.parent !== null;
      case "toolResult": {
        const wasRunning = this.subagents.get(item.id)?.status === "running";
        if (this.subagents.toolResult(item)) {
          // A nested Agent result changes both the parent's tool step and the child's record.
          this.host.subagentRowBook.markDirty(item.id);
          this.host.subagentChanged(this.subagents.get(item.parent ?? item.id));
        }
        if (wasRunning && this.subagents.get(item.id)?.status !== "running") this.host.subagentEnded(item.id);
        // The call that started it (not a SendMessage call's result) came back with claude's connection error.
        if (this.subagents.get(item.id)?.id === item.id) this.noteSubagentEnd(item.id, item.output);
        return item.parent !== null;
      }
      case "subagentRuntime":
        if (this.subagents.runtime(item.id, item.runtime, item.model)) this.host.subagentChanged(this.subagents.get(item.id), true);
        return true;
      case "subagentWaitingOn":
        if (this.subagents.waitingOn(item.id, item.on)) this.host.subagentChanged(this.subagents.get(item.id), true);
        return true;
      case "subagentOutput":
        if (this.subagents.output(item.id, item.counter, item.tokens)) this.host.subagentChanged(this.subagents.get(item.id), true);
        return true;
      case "subagentExecution":
        if (this.subagents.execution(item.id, item.execution)) this.host.subagentChanged(this.subagents.get(item.id));
        return true;
      case "subagentText":
        if (this.subagents.text(item.parent, item.text)) this.host.subagentChanged(this.subagents.get(item.parent), true);
        return true;
      case "subagentUser":
        if (this.subagents.said(item.parent, item.text, item.from)) this.host.subagentChanged(this.subagents.get(item.parent), true);
        return true;
      case "subagentStarted":
        // Initial ownership comes from the Agent call, never from whichever turn is now visible.
        if (this.subagents.started(item, undefined, isWorkerType(item.type) ? this.jobOfTurn() : undefined)) this.host.subagentChanged(this.subagents.get(item.id));
        if (item.background) this.addBackgroundTask(this.subagents.get(item.id)?.id ?? item.id, "agent", item.description);
        // A worker started for a bot's @: its news goes back to that bot (`callInWork`).
        if (isWorkerType(item.type)) this.linkCallInWork(item.id, item.execution?.run, item.interruptedRun);
        // A worker for handed-over work: its report carries the hand-back.
        if (capabilitiesOf(this.engine).workersRunIn === "head" && this.turn?.conducted && this.turn.handoffId
          && (item.type === "codex-worker" || item.type === "agy-worker" || item.type === "ccb-core:component-editor")) {
          this.managedTaskHandoffs.set(item.id, this.turn.handoffId);
        }
        return true;
      case "subagentEnded": {
        const known = this.subagents.get(item.id)?.id ?? this.subagents.list.find(child=>child.agentID===item.id)?.id;
        // A worker's chip is its ledger's (`projectWorker`); other background work ends here.
        if (!isWorkerType((known ? this.subagents.get(known) : undefined)?.type)) this.endBackground(known ?? item.id, item.status, item.summary);
        const ended = this.subagents.ended(item);
        // A notification says more than the error, so a failed one counts if any line is it.
        if (known && (item.status.toLowerCase() === "failed" || item.status.toLowerCase() === "error" || this.cutOffByNetwork.has(known) || isConnectionError(item.summary ?? ""))) {
          this.noteSubagentEnd(known, connectionErrorLine(item.summary ?? ""));
        }
        if (ended) {
          this.host.subagentEnded(ended.id);
          this.host.subagentChanged(ended);
        }
        return true;
      }
      case "subagentWaiting":
        return true;
      default:
        return false;
    }
  }

  /** Earlier runs of a resumed subagent are immutable once a run ends; cache them per (record, runs count). */
  private readonly earlierRunsCache = new WeakMap<SubagentRecord, { count: number; runs: SubagentHistory["runs"] }>();
  /** Last step-visible state emitted for a top-level subagent (`turn.steps` / `message.updated`), keyed by subagent id. */
  private readonly stepViewStamp = new Map<string, string>();

  private earlierRuns(subagent: SubagentRecord): SubagentHistory["runs"] {
    const count = subagent.runs ?? 0;
    if (!count) return [];
    const cached = this.earlierRunsCache.get(subagent);
    if (cached && cached.count === count) return cached.runs;
    try {
      const runs = this.store.readSubagentSteps(subagent.id).runs;
      this.earlierRunsCache.set(subagent, { count, runs });
      return runs;
    } catch (error) {
      this.log(`subagent ${subagent.id} steps cannot be read: ${String(error)}`);
      return [];
    }
  }

  /** It changed: saved, its view sent, and the step that sent it (status, count) drawn again. */
  subagentChanged(subagent: SubagentRecord | undefined, progress = false, redrawLine = true) {
    if (!subagent) return;
    this.saveSubagents(progress && subagent.status === "running", subagent);
    if (!subagent.parentID) this.options.agents?.observed(this.hostFacts(), subagent, this.workerViews.get(subagent.id));
    this.rowsChanged();
    // The current run's tail is in memory; earlier runs (immutable once ended) are cached per run count.
    const live = subagent.runs ? { runs: this.earlierRuns(subagent), steps: subagent.steps } : undefined;
    this.emit({ type: "subagent.updated", botId: this.id, subagent: subagentView(subagent, this.speaker, this.subagents, this.engine, live, this.resumeRunOf(subagent.id)) });
    const top = subagent.parentID ? this.subagents.get(subagent.parentID) ?? subagent : subagent;
    const turnStep = this.turn?.steps.findLast((step) => step.id === top.id);
    let record: ChatRecord | undefined;
    let recStep: StepRecord | undefined;
    if (redrawLine) {
      for (let i = this.records.length - 1, seen = 0; i >= 0 && seen < 80; i--, seen++) {
        const candidate = this.records[i]!;
        if (candidate === this.turn?.record) continue;
        const found = candidate.steps?.findLast((step) => step.id === top.id);
        if (found) { record = candidate; recStep = found; break; }
      }
    }
    if (!turnStep && !recStep) return;
    // Skip emitting `turn.steps` / `message.updated` when nothing the step chip shows changed (so EventTap coalescing holds, CS-19).
    const sat = this.subagents.satelliteOf?.(top.id);
    const stamp = `${turnStep ? `t:${this.turn!.id}:${turnStep.done ? 1 : 0}:${turnStep.failed ? 1 : 0}` : ""}`
      + `|${recStep ? `m:${record!.id}:${recStep.done ? 1 : 0}:${recStep.failed ? 1 : 0}` : ""}`
      + `|${top.description}|${top.status}|${toolCount(top)}|${top.wait ? 1 : 0}|${sat ? `${sat.place}:${sat.state}` : ""}`;
    if (this.stepViewStamp.get(top.id) === stamp) return;
    if (this.stepViewStamp.size > 500) this.stepViewStamp.clear();
    this.stepViewStamp.set(top.id, stamp);
    if (turnStep && this.turn) this.emitSteps(this.turn);
    if (record) this.emit({ type: "message.updated", botId: this.id, message: this.messageView(record) });
  }

  /** A subagent ended: the step that sent it is done, and a silent turn will have to say what came of it. */
  subagentEnded(id: string) {
    const subagent = this.subagents.get(id);
    if (!subagent) return;
    if (!subagent.parentID) this.options.agents?.ended(this.hostFacts(), subagent, this.workerViews.get(subagent.id));
    // One another bot owns: its news is that bot's (its report is routed there), so no turn of this head reports it.
    const moved = !subagent.parentID && (this.options.agents?.movedOut(this.engine).has(subagent.id) ?? false);
    this.endSubagentTasks(subagent.id);
    const mark = (steps: StepRecord[] | undefined) => {
      const step = steps?.findLast((candidate) => candidate.id === id);
      if (!step) return false;
      step.done = true;
      step.failed = subagent.status === "failed";
      return true;
    };
    if (!mark(this.turn?.steps)) {
      for (let i = this.records.length - 1; i >= Math.max(0, this.records.length - 80); i--) {
        if (mark(this.records[i]!.steps)) { this.persist(true); break; }
      }
    }
    if (moved) { /* routed to its owner */ }
    else if (this.turn && this.turn.origin !== "tidy") this.turn.ended.push(id);
    else this.turns.subagentEnded(id);
    if (!this.turn && !this.queue.length && !this.tidying) this.scheduleIdle();
    this.checkSettingsHold();
  }

  /** A subagent's call returned or it ended with claude's connection error: then it waits for the network like the bot. */
  noteSubagentEnd(id: string, text: string) {
    const subagent = this.subagents.get(id);
    if (!subagent || subagent.status === "running" || !(this.cutOffByNetwork.has(id) || isConnectionError(text))) return;
    this.cutOffByNetwork.delete(id);
    this.recordOutage({ subagents: [id] });
  }
}
