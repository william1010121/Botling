// Worker waits (app_wait): the half of `BotWorkers` the bot's wait routines ask.
import type { WorkerHost, WorkerSendResult } from "../agent/workers";
import { isWorkerType } from "../agent/workers";
import { capabilitiesOf } from "../agent/capabilities";
import type { Engine } from "../heads";
import type { WaitProgress } from "../../contract/waits";
import type { ProgressReading } from "../worker-core/progress-check";
import { toSwiftDate } from "../store/records";
import { BotSubagentItems } from "./subagent-items";

export abstract class BotWorkerWaits extends BotSubagentItems {
  abstract commandWorker(
    nativeId: string, action: { kind: "message"; text: string; resumeRun?: number } | { kind: "stop" },
  ): Promise<WorkerSendResult | { ok: true; how: "stopped" }>;
  abstract workerHostFor(nativeId: string, load?: boolean): WorkerHost | null;

  // ---- Worker waits (app_wait): what the bot's wait routines ask of its workers ----

  private waitHolder(engine: Engine, id: string) {
    return this.members.find((bot) => bot.engine === engine && bot.subagents.get(id)) ?? this.members.find((bot) => bot.subagents.get(id));
  }

  /** Where the worker a wait routine is for stands: still in the run that asked, waiting, moved on, or unknown. */
  waitingWorker(engine: Engine, id: string, routine: string): "running" | "waiting" | "dropped" | "gone" {
    const record = this.waitHolder(engine, id)?.workers.workerViews.get(id);
    if (!record) return "gone";
    if (record.wait?.routine !== routine) return record.status === "running" ? "running" : "dropped";
    // A report on its way to the coordinator goes first: a wake now would start a run that drops it.
    return record.status === "running" || record.cleanup === "pending" || record.report.state === "pending" || record.report.state === "dispatching" ? "running" : "waiting";
  }

  /** Every member's workers that wait. */
  waitingWorkers(): { engine: Engine; id: string; routine: string }[] {
    return this.members.flatMap((bot) => [...bot.workers.workerViews.values()]
      .filter((record) => record.wait && record.status !== "running")
      .map((record) => ({ engine: bot.engine, id: record.id, routine: record.wait!.routine })));
  }

  /** What a fresh worker is told of the one that waited. */
  waitingTask(engine: Engine, id: string): { name: string; group?: string; instructions: string } | null {
    const record = this.waitHolder(engine, id)?.workers.workerViews.get(id);
    return record ? { name: record.name, ...(record.group ? { group: record.group } : {}), instructions: record.instructions } : null;
  }

  /** Resumes it in its own session ("cold": its cache window has passed; "gone": it cannot be; "dropped": it moved on). */
  async wakeWorker(engine: Engine, id: string, routine: string, words: string): Promise<"sent" | "busy" | "cold" | "gone" | "dropped"> {
    const state = this.waitingWorker(engine, id, routine);
    if (state !== "waiting") return state === "running" ? "busy" : state;
    try {
      const sent = await this.commandWorker(id, { kind: "message", text: words });
      if (sent.ok) return "sent";
      if ("cold" in sent && sent.cold) return "cold";
      this.log(`worker ${id}: not woken after its wait: ${sent.reason}`);
      return "busy" in sent && sent.busy ? "busy" : "gone";
    } catch (error) {
      this.log(`worker ${id}: not woken after its wait: ${(error as Error).message}`);
      return "gone";
    }
  }

  /** Ends its wait with no resume, its report going to its owner with `note` in front. False: no core holds that wait. */
  async endWorkerWait(engine: Engine, id: string, note: string, routine?: string): Promise<boolean> {
    const holder = this.waitHolder(engine, id);
    const record = holder?.workers.workerViews.get(id);
    if (!holder || !record?.wait || (routine && record.wait.routine !== routine)) return false;
    try {
      const host = holder.workers.reachWorkerHost(id);
      return host ? await host.stopWorker(id, note) : false;
    } catch (error) {
      this.log(`worker ${id}: its wait could not be ended: ${(error as Error).message}`);
      return false;
    }
  }

  /** What its app_progress command said, for its row in the pane. */
  workerProgress(engine: Engine, id: string, reading: ProgressReading | null): void {
    const holder = this.waitHolder(engine, id);
    const row = holder?.subagents.get(id);
    if (row) holder!.subagents.progressed(row.id, reading);
  }

  /** Whether its job reads complete, by its app_progress or by its wait's own last check: it may still be finishing. */
  workerJobFull(engine: Engine, id: string, routine: string): boolean {
    const holder = this.waitHolder(engine, id);
    const row = holder?.subagents.get(id);
    const notes = row && holder!.subagents.notesOf(row.id);
    const full = (read?: WaitProgress) => !!read && (read.total === undefined ? read.percent >= 100 : read.total > 0 && read.current! >= read.total);
    return full(notes?.progress?.progress) || (notes?.check?.routine === routine && full(notes.check.progress));
  }

  /** Its wait was checked: the row says when, and what the check printed. */
  workerWaitChecked(engine: Engine, id: string, routine: string, at: number, broken: boolean, output: string, command: string): void {
    const holder = this.waitHolder(engine, id);
    const row = holder?.subagents.get(id);
    if (!holder || row?.wait?.routine !== routine) return;
    holder.subagents.checked(row.id, { routine, command, output, broken });
    row.wait = { ...row.wait, lastCheck: toSwiftDate(at), broken };
    holder.workers.subagentChanged(row, false, false);
  }

  /** The host of one of this member's workers, its Codex or Antigravity head woken for it when it sleeps. */
  reachWorkerHost(id: string): WorkerHost | null {
    const host = this.workerHostFor(id, true);
    if (host || capabilitiesOf(this.engine).workersRunIn !== "head" || !isWorkerType(this.subagents.get(id)?.type)) return host;
    this.host.ensureHead();
    return this.workerHostFor(id);
  }
}
