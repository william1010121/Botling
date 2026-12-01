import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ContractError } from "../../contract";
import type { WorkflowCommand, PipelineCardView, WorkflowStatus, WorkflowPlanView, WorkflowPlanningFailure } from "../../contract/workflow";
import type { ModelDiscovery, ModelEngine } from "../../contract/model-discovery";
import { pipelineCapabilities } from "../agent/pipeline-access";
import { writeFileAtomic } from "../durable/atomic";
import type { WorkerCore, WorkerLedgerRecord } from "../worker-core";
import { monitorStateSchema, type MonitorEvent } from "./monitor";
import { pipelineText, UNCONFIRMED_RESTART, UNCONFIRMED_SHUTDOWN } from "./report";
import { PipelineRunner, pipelineRun, retryablePipelineSteps, type PipelineRun } from "./runner";
import { projectWorkspaceScope } from "../project-workspace-scope";
import { pipelinePlanSchema, preflightPipeline, validateGraph, type ResolvedStep } from "./spec";
import type { PipelineTool } from "./tools";

const token = z.string().uuid();
const savedRun = z.object({
  id: token, plan: pipelinePlanSchema,
  state: z.enum(["ready", "running", "cancelling", "done", "failed", "cancelled", "denied", "expired"]),
  steps: z.array(z.object({
    id: z.string(), workerId: token,
    state: z.enum(["waiting", "running", "done", "failed", "skipped", "cancelled"]),
    result: z.string().max(2_000).nullable(),
    monitor: monitorStateSchema.optional(),
    unconfirmed: z.enum(["restart", "shutdown"]).optional(),
  }).strict()).min(1).max(16),
  report: z.string().optional(),
}).strict();
const savedEntry = z.object({
  owner: z.string(), scope: z.object({ path: z.string(), identity: z.string() }).strict(),
  expires: z.number().finite(), requested: z.boolean(), run: savedRun,
  retryOf: token.optional(),
  workflow: z.object({ request: token, goal: z.string().min(1).max(4_000), startedAt: z.number().finite().optional(),
    endedAt: z.number().finite().optional(), dismissed: z.literal(true).optional(), persistedDock: z.literal(true).optional() }).strict().optional(),
}).strict();
type Entry = z.output<typeof savedEntry>;
type Scope = Entry["scope"];

/** Declining a retry leaves the last executed result available for a fresh review. */
function retrySource(entry: Entry, entries: ReadonlyMap<string, Entry>): Entry {
  while (entry.retryOf && (entry.run.state === "denied" || entry.run.state === "expired")) {
    entry = entries.get(entry.retryOf)!;
  }
  return entry;
}
type Card = { close(outcome: string): void };
export interface PipelineOwner {
  folder(): string;
  models(engine: ModelEngine): Promise<ModelDiscovery>;
  worker(step: ResolvedStep, id: string, path: string, projected: (record: WorkerLedgerRecord) => void,
    observed: (event: MonitorEvent) => void): WorkerCore;
  canResume(record: WorkerLedgerRecord): boolean;
  approve(text: string, choose: (allow: boolean) => void): Card;
  report(id: string, text: string): void;
}

const PLAN_LIFETIME = 10 * 60_000;
const WATCH_TIMEOUT = 5_000;
const WORKFLOW_TURN_PREFIX = "t-workflow-";
const workflowTurn = (request: string) => WORKFLOW_TURN_PREFIX + request;
type WorkflowDraft = { owner: string; request: string; goal: string; pending: boolean; version: string;
  failure?: WorkflowPlanningFailure; timer?: ReturnType<typeof setTimeout> };

export class PipelineService {
  private readonly drafts = new Map<string, WorkflowDraft>();
  private readonly versions = new Map<string, string>();
  private readonly watchers = new Map<string, Set<() => void>>();
  private readonly retries = new Map<string, string>();
  private readonly entries = new Map<string, Entry>();
  private readonly runners = new Map<string, PipelineRunner>();
  private readonly cards = new Map<string, Card>();
  private readonly deadlines = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly file: string;
  private accepting = false;

  constructor(private readonly dataDir: string, private readonly owner: (id: string) => PipelineOwner | undefined,
    private readonly log: (line: string) => void = () => {}) {
    this.file = join(dataDir, "pipelines.json");
  }

  activate(): void {
    if (this.accepting) return;
    let raw: string;
    try { raw = readFileSync(this.file, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Pipeline state could not be read.");
      this.accepting = true;
      return;
    }
    let saved: Entry[];
    try {
      saved = z.object({ version: z.literal(1), entries: z.array(savedEntry) }).strict().parse(JSON.parse(raw)).entries;
      if (new Set(saved.map(entry => entry.run.id)).size !== saved.length) throw new Error();
      const preceding = new Map<string, Entry>();
      const retried = new Set<string>();
      for (const entry of saved) {
        const { run, retryOf } = entry;
        // Older runs recorded these safety failures in the result before the ledger had a flag.
        for (const row of run.steps) {
          if (row.state !== "failed" || row.unconfirmed) continue;
          if (row.result === UNCONFIRMED_RESTART) row.unconfirmed = "restart";
          if (row.result === UNCONFIRMED_SHUTDOWN) row.unconfirmed = "shutdown";
        }
        if (retryOf) {
          const parent = preceding.get(retryOf);
          const source = parent && retrySource(parent, preceding);
          const steps = source && retryablePipelineSteps(source.run);
          if (!parent || !source || !steps?.length || retried.has(retryOf) || entry.workflow || !entry.requested ||
              entry.owner !== parent.owner || entry.scope.path !== parent.scope.path || entry.scope.identity !== parent.scope.identity ||
              JSON.stringify(run.plan) !== JSON.stringify(parent.run.plan)) throw new Error();
          const rerunning = new Set(steps.map(step => step.id));
          const oldWorkers = new Set([...parent.run.steps, ...source.run.steps].map(step => step.workerId));
          if (run.steps.some((row, index) => rerunning.has(row.id) ? oldWorkers.has(row.workerId) :
            JSON.stringify(row) !== JSON.stringify(source.run.steps[index]))) throw new Error();
          retried.add(retryOf);
        }
        preceding.set(run.id, entry);
        validateGraph(run.plan.steps, run.plan.report);
        if (run.steps.length !== run.plan.steps.length || run.steps.some((row, i) => row.id !== run.plan.steps[i]?.id ||
              (row.monitor && (!run.plan.steps[i]?.monitor || (row.state === "done" && !row.monitor.reason)))) ||
            new Set(run.steps.map(row => row.workerId)).size !== run.steps.length) throw new Error();
      }
    } catch { throw new Error("Pipeline state could not be validated."); }
    for (const entry of saved) {
      this.entries.set(entry.run.id, entry);
      if (entry.retryOf) this.retries.set(entry.retryOf, entry.run.id);
    }
    this.accepting = true;
    for (const entry of saved) {
      if (entry.run.state === "ready") {
        if (entry.expires <= Date.now()) this.refuse(entry, "expired");
        else if (!this.owner(entry.owner)) this.refuse(entry, "denied");
        else {
          this.expire(entry);
          if (entry.requested) this.showCard(entry);
        }
      } else if (entry.run.state === "running" || entry.run.state === "cancelling") this.runner(entry).restore();
      else this.deliver(entry);
    }
  }

  startWorkflow(owner: string, request: string, goal: string,
    revision: { request: string; instruction: string } | undefined,
    start: (turnId: string, goal: string, previous?: WorkflowPlanView, instruction?: string) => Promise<unknown>): void {
    this.requireOwner(owner);
    if (!this.accepting) throw new ContractError("conflict", "Pipelines are unavailable.");
    const turnId = workflowTurn(request);
    if (this.drafts.has(turnId) || this.workflowEntry(owner, request)) return;
    const previous = revision && this.workflowEntry(owner, revision.request);
    if (revision && (!previous || previous.run.state !== "ready" || previous.expires <= Date.now())) {
      throw new ContractError("conflict", "The workflow plan is no longer available to revise.");
    }
    const draft: WorkflowDraft = { owner, request, goal: previous?.workflow?.goal ?? goal, pending: true, version: randomUUID() };
    this.drafts.set(turnId, draft);
    const finish = (failure: WorkflowPlanningFailure) => {
      if (this.drafts.get(turnId) !== draft) return;
      draft.pending = false;
      draft.version = randomUUID();
      if (!this.workflowEntry(owner, request)) {
        draft.failure = failure;
        this.log(`workflow.plan ${request}: ${failure}`);
      }
      this.wakeWorkflow(request);
    };
    const timer = draft.timer = setTimeout(() => {
      this.drafts.delete(turnId);
      if (draft.pending && !this.workflowEntry(owner, request)) this.log(`workflow.plan ${request}: planningTimedOut`);
      this.wakeWorkflow(request);
    }, PLAN_LIFETIME);
    timer.unref();
    try {
      void start(turnId, draft.goal, previous && this.workflowPlan(previous), revision?.instruction).then(
        status => finish(status === "failed" ? "headFailed" : status === "stopped" ? "planningStopped" : "notValidated"),
        () => finish("headFailed"),
      );
    } catch (error) {
      clearTimeout(timer);
      this.drafts.delete(turnId);
      this.log(`workflow.plan ${request}: head could not start the planning turn`);
      throw error;
    }
  }

  async workflowStatus(owner: string, request?: string, after?: string, inline?: true, includeExpired?: true): Promise<WorkflowStatus> {
    const read = () => inline
      ? request ? this.inlineView(owner, request) : { kind: "unavailable" as const, version: "" }
      : this.workflowView(owner, request, includeExpired);
    const view = read();
    if (!request || view.version !== after || view.kind === "unavailable") return view;
    await new Promise<void>(resolve => {
      const set = this.watchers.get(request) ?? new Set();
      this.watchers.set(request, set);
      const finish = () => {
        clearTimeout(timer);
        set.delete(finish);
        if (!set.size) this.watchers.delete(request);
        resolve();
      };
      const timer = setTimeout(finish, WATCH_TIMEOUT);
      set.add(finish);
    });
    return read();
  }

  async workflowAction(owner: string, request: string, action: Extract<z.infer<typeof WorkflowCommand>, { type: "workflow.action" }>["action"]): Promise<WorkflowStatus> {
    if (!this.accepting) throw new ContractError("conflict", "Pipelines are unavailable.");
    this.requireOwner(owner);
    if (action === "request" || action === "cancel-inline" || action === "retry") {
      return this.inlineAction(owner, request, action);
    }
    const entry = this.workflowEntry(owner, request);
    if (!entry) throw new ContractError("not_found", "No such workflow review.");
    if (action === "dismiss") {
      if (active(entry.run) || entry.workflow?.startedAt === undefined) {
        throw new ContractError("conflict", "Only a finished workflow can be dismissed.");
      }
      if (!entry.workflow.dismissed) this.persist({ ...entry, workflow: { ...entry.workflow, dismissed: true } });
      return { kind: "idle", version: "" };
    }
    if (action === "approve") {
      if (entry.run.state === "ready") this.decide(entry, true);
      const state = this.entries.get(entry.run.id)?.run.state;
      if (state === "denied" || state === "expired") this.log(`workflow.action ${request}: approval ${state}`);
    } else if (entry.run.state === "running" || entry.run.state === "cancelling") {
      await this.tool(owner, "app_pipeline_cancel", { pipeline_id: entry.run.id }, () => true);
    }
    return this.workflowView(owner, request);
  }

  private inlineEntry(owner: string, id: string): Entry | undefined {
    const entry = this.entries.get(id);
    return entry?.owner === owner && !entry.workflow ? entry : undefined;
  }

  private rootId(entry: Entry): string {
    while (entry.retryOf) entry = this.entries.get(entry.retryOf)!;
    return entry.run.id;
  }

  private inlineView(owner: string, root: string): WorkflowStatus {
    let entry = this.inlineEntry(owner, root);
    if (!entry || entry.retryOf) return { kind: "unavailable", version: "" };
    let next: string | undefined;
    while ((next = this.retries.get(entry.run.id))) entry = this.entries.get(next)!;
    const { run, requested, retryOf } = entry;
    const source = retrySource(entry, this.entries).run;
    const plan = this.planView(entry, root, "Workflow");
    const retrySteps = retryOf && run.state === "ready"
      ? retryablePipelineSteps(retrySource(this.entries.get(retryOf)!, this.entries).run).map(step => step.id) : undefined;
    const base = { attempt: run.id, plan, retrySteps };
    const { state, steps, report } = source;
    let pipeline: PipelineCardView;
    if (state === "ready") pipeline = { ...base, state, approvalRequested: requested };
    else if (state === "denied" || state === "expired") pipeline = { ...base, state };
    else pipeline = { ...base, state, run: { state, plan, steps, report: report ?? null },
      canRetry: retryablePipelineSteps(source).length > 0 };
    return { kind: "pipeline", pipeline, version: this.versions.get(root) ?? run.id };
  }

  private async inlineAction(owner: string, id: string, action: "request" | "cancel-inline" | "retry"): Promise<WorkflowStatus> {
    const entry = this.inlineEntry(owner, id);
    if (!entry) throw new ContractError("not_found", "No such inline workflow.");
    const root = this.rootId(entry);
    if (action === "request" && !entry.retryOf) {
      await this.tool(owner, "app_pipeline_run", { pipeline_id: id }, () => true);
    } else if (action === "cancel-inline" && (entry.run.state === "running" || entry.run.state === "cancelling")) {
      await this.tool(owner, "app_pipeline_cancel", { pipeline_id: id }, () => true);
    } else if (action === "retry") {
      const idOfRetry = this.retries.get(id);
      const pending = idOfRetry && this.entries.get(idOfRetry);
      if (!idOfRetry) this.requestRetry(entry);
      else if (pending && pending.run.state === "ready" && pending.expires > Date.now() && !this.cards.has(idOfRetry)) {
        this.assertScope(owner, pending.scope);
        this.showCard(pending);
      }
    }
    return this.inlineView(owner, root);
  }

  private requestRetry(entry: Entry): void {
    const source = retrySource(entry, this.entries).run;
    const pending = retryablePipelineSteps(source);
    if (!pending.length) throw new ContractError("conflict", "This pipeline cannot be retried.");
    this.assertScope(entry.owner, entry.scope);
    const ids = new Set(pending.map(step => step.id));
    const run = pipelineRun(entry.run.plan);
    const preserved = new Map(source.steps.map(row => [row.id, row]));
    run.steps = run.steps.map(row => ids.has(row.id) ? row : structuredClone(preserved.get(row.id)!));
    const retry: Entry = { ...entry, run, requested: true, retryOf: entry.run.id, expires: Date.now() + PLAN_LIFETIME };
    this.persist(retry);
    this.expire(retry);
    this.showCard(retry);
  }

  private workflowEntry(owner: string, request: string): Entry | undefined {
    return [...this.entries.values()].find(entry => entry.owner === owner && entry.workflow?.request === request);
  }

  private workflowPlan(entry: Entry): WorkflowPlanView {
    return this.planView(entry, entry.workflow!.request, entry.workflow!.goal);
  }

  private planView(entry: Entry, id: string, goal: string): WorkflowPlanView {
    return { id, goal, workspace: entry.scope.path, steps: this.view(entry).plan.steps };
  }

  private latestWorkflowRun(owner: string): Entry | undefined {
    let latestActive: Entry | undefined;
    let latestFinished: Entry | undefined;
    for (const entry of this.entries.values()) {
      if (entry.owner !== owner || entry.workflow?.startedAt === undefined) continue;
      if (entry.run.state === "running" || entry.run.state === "cancelling") latestActive = entry;
      else if (entry.workflow.persistedDock && entry.workflow.startedAt >= (latestFinished?.workflow?.startedAt ?? -Infinity)) latestFinished = entry;
    }
    // Keep the newest terminal result as the acknowledgement boundary. Never fall back to an older dock.
    return latestActive ?? latestFinished;
  }

  private workflowView(owner: string, request?: string, includeExpired?: true): WorkflowStatus {
    const entry = request ? this.workflowEntry(owner, request) : this.latestWorkflowRun(owner);
    if (!entry) {
      if (!request) return { kind: "idle", version: "" };
      const draft = this.drafts.get(workflowTurn(request));
      if (!draft || draft.owner !== owner) return { kind: "unavailable", version: "" };
      if (draft.pending) return { kind: "planning", version: draft.version };
      return { kind: "unavailable", version: draft.version, reason: draft.failure };
    }
    const { state } = entry.run;
    const version = this.versions.get(entry.run.id) ?? entry.run.id;
    if (entry.workflow?.dismissed && !includeExpired) return { kind: "idle", version: "" };
    if (state === "expired" && includeExpired) return { kind: "review", version, plan: this.workflowPlan(entry), expired: true };
    if (state === "denied" || state === "expired") return { kind: "unavailable", version };
    const plan = this.workflowPlan(entry);
    if (state === "ready") return { kind: "review", version, plan };
    const { steps, report } = entry.run;
    const { startedAt, endedAt } = entry.workflow!;
    return { kind: "run", version, run: { state, plan, steps, report: report ?? null, startedAt, endedAt } };
  }

  private wakeWorkflow(request: string): void {
    for (const wake of this.watchers.get(request) ?? []) wake();
  }

  async tool(owner: string, name: PipelineTool, args: Record<string, unknown>, stillCaller: () => boolean, turnId?: string): Promise<unknown> {
    if (!this.accepting || !stillCaller()) throw new Error("Pipeline tools require an active coordinator.");
    if (name === "app_pipeline_preflight") {
      if (!Object.hasOwn(args, "spec") || Object.keys(args).length !== 1) throw new Error("Supply only the pipeline spec.");
      const workflow = turnId?.startsWith(WORKFLOW_TURN_PREFIX);
      const draft = turnId ? this.drafts.get(turnId) : undefined;
      if (workflow && (!draft || draft.owner !== owner || !draft.pending)) throw new Error("Workflow planning has ended.");
      const scope = this.scope(owner);
      const plan = await preflightPipeline(args.spec, engine => this.requireOwner(owner).models(engine));
      if (!this.accepting || !stillCaller()) throw new Error("The coordinator changed during preflight.");
      if (draft && (this.drafts.get(turnId!) !== draft || !draft.pending || this.workflowEntry(owner, draft.request))) {
        throw new Error("The workflow plan is no longer pending.");
      }
      this.assertScope(owner, scope);
      if (plan.steps.some(step => !pipelineAccessAllowed(step))) throw new Error("The selected engine cannot write within a pipeline workspace.");
      const run = pipelineRun(plan);
      const entry: Entry = { owner, scope, run, expires: Date.now() + PLAN_LIFETIME, requested: false,
        ...(draft ? { workflow: { request: draft.request, goal: draft.goal } } : {}) };
      this.persist(entry);
      this.expire(entry);
      return this.view(entry);
    }
    const parsed = z.object({ pipeline_id: token }).strict().safeParse(args);
    if (!parsed.success) throw new Error("A valid pipeline_id is required.");
    const entry = this.entries.get(parsed.data.pipeline_id);
    if (!entry || entry.owner !== owner) throw new Error("Unknown pipeline_id.");
    if (name === "app_pipeline_run") {
      if (entry.retryOf) throw new Error("Review this retry in the native approval card.");
      if (entry.workflow && entry.run.state === "ready") throw new Error("Approve this plan in the Workflow review.");
      if (entry.run.state === "ready") {
        if (entry.expires <= Date.now()) this.refuse(entry, "expired");
        else {
          this.assertScope(owner, entry.scope);
          if (!entry.requested) this.persist({ ...entry, requested: true });
          this.showCard(this.entries.get(entry.run.id)!);
        }
      }
    } else if (name === "app_pipeline_cancel") {
      this.dismiss(entry.run.id, "Cancelled");
      await this.runner(entry).cancel();
    }
    return this.view(this.entries.get(entry.run.id)!);
  }

  async cancelOwner(owner: string): Promise<void> {
    for (const [turn, draft] of this.drafts) {
      if (draft.owner !== owner) continue;
      clearTimeout(draft.timer);
      this.drafts.delete(turn);
      this.wakeWorkflow(draft.request);
    }
    const cancellations = await Promise.allSettled([...this.entries.values()].filter(entry => entry.owner === owner && active(entry.run)).map(async entry => {
      this.dismiss(entry.run.id, "Pipeline owner removed");
      return this.runner(entry).cancel();
    }));
    if (cancellations.some(result => result.status === "rejected")) this.log("Could not cancel every pipeline for the removed bot.");
    const removed = [...this.entries.values()].filter(entry => entry.owner === owner && entry.workflow);
    if (removed.length === 0) return;
    const next = new Map(this.entries);
    for (const entry of removed) next.delete(entry.run.id);
    this.writeEntries(next);
    for (const entry of removed) {
      this.entries.delete(entry.run.id);
      this.versions.delete(entry.run.id);
      this.wakeWorkflow(entry.workflow!.request);
    }
  }

  async close(): Promise<void> {
    this.accepting = false;
    for (const draft of this.drafts.values()) clearTimeout(draft.timer);
    this.drafts.clear();
    for (const request of this.watchers.keys()) this.wakeWorkflow(request);
    for (const timer of this.deadlines.values()) clearTimeout(timer);
    this.deadlines.clear();
    await Promise.all([...this.runners.values()].map(runner => runner.close()));
  }

  private scope(owner: string) { return projectWorkspaceScope(this.requireOwner(owner).folder(), this.dataDir); }
  private requireOwner(id: string): PipelineOwner {
    const owner = this.owner(id);
    if (!owner) throw new Error("The pipeline owner is unavailable.");
    return owner;
  }

  private assertScope(id: string, approved: Scope): void {
    const current = this.scope(id);
    if (current.path !== approved.path || current.identity !== approved.identity) throw new Error("The approved workspace identity changed.");
  }

  private runner(entry: Entry): PipelineRunner {
    let runner = this.runners.get(entry.run.id);
    if (!runner) {
      runner = new PipelineRunner(structuredClone(entry.run), {
        changed: run => {
          if (!this.entries.has(run.id)) return;
          this.persist({ ...entry, run });
          if (!active(run)) {
            this.runners.delete(run.id);
            this.deliver({ ...entry, run });
          }
        },
        verify: async step => {
          const catalog = await this.requireOwner(entry.owner).models(step.engine);
          if (catalog.status !== "ready" || !catalog.models.some(model => model.id === step.model &&
            (!step.effort || model.efforts?.includes(step.effort)))) throw new Error("The approved model is unavailable.");
        },
        guard: () => {
          if (!this.accepting || !pipelinePlanAllowed(entry.run)) throw new Error("Pipeline execution unavailable.");
          this.assertScope(entry.owner, entry.scope);
        },
        worker: (step, id, projected, observed) => this.requireOwner(entry.owner).worker(step, id, entry.scope.path, projected, observed),
        canResume: record => this.requireOwner(entry.owner).canResume(record),
      });
      this.runners.set(entry.run.id, runner);
    }
    return runner;
  }

  private showCard(entry: Entry): void {
    const id = entry.run.id;
    if (this.cards.has(id)) return;
    const waiting = new Set(entry.run.steps.filter(row => row.state === "waiting").map(row => row.id));
    const fields = entry.run.plan.steps.filter(step => waiting.has(step.id)).map(step =>
      `${step.id} · ${step.engine}:${step.model}${step.effort ? ` (${step.effort})` : ""} · ${pipelineAccessLabel(step)}` +
      (step.needs.length ? ` · waits for ${step.needs.join(", ")}` : "") +
      (step.monitor ? ` · monitor up to ${step.monitor.maxMinutes} minutes, stops when task ends` : "") +
      `\n  ${JSON.stringify(step.task)}`);
    const preserved = entry.retryOf ? entry.run.steps.filter(row => row.state === "done").map(row => row.id) : [];
    const details = [`Workspace: ${JSON.stringify(entry.scope.path)}`,
      ...(preserved.length ? [`Reused completed steps: ${preserved.join(", ")}`] : []), ...fields].join("\n");
    const title = entry.retryOf ? "Pipeline retry approval" : "Pipeline approval";
    const card = this.requireOwner(entry.owner).approve(`${title}\n\n${pipelineText(details)}`, allow => {
      const current = this.entries.get(id);
      if (!this.accepting || !current || current.run.state !== "ready" || !current.requested || !this.cards.has(id)) return;
      this.decide(current, allow);
    });
    this.cards.set(id, card);
  }

  private decide(entry: Entry, allow: boolean): void {
    this.dismiss(entry.run.id, allow ? "Approved" : "Declined");
    if (entry.expires <= Date.now()) return this.refuse(entry, "expired");
    if (!allow) return this.refuse(entry, "denied");
    try { this.assertScope(entry.owner, entry.scope); }
    catch { return this.refuse(entry, "denied"); }
    this.runner(entry).start();
  }

  private expire(entry: Entry): void {
    this.deadlines.set(entry.run.id, setTimeout(() => {
      const current = this.entries.get(entry.run.id);
      if (current?.run.state === "ready") this.refuse(current, "expired");
    }, Math.max(0, entry.expires - Date.now())));
  }

  private refuse(entry: Entry, state: "denied" | "expired"): void {
    this.dismiss(entry.run.id, state === "expired" ? "Approval expired" : "Declined");
    this.runner(entry).refuse(state);
  }

  private dismiss(id: string, outcome: string): void {
    const card = this.cards.get(id);
    this.cards.delete(id);
    card?.close(outcome);
    clearTimeout(this.deadlines.get(id));
    this.deadlines.delete(id);
  }

  private persist(entry: Entry): void {
    if (entry.workflow && entry.run.state !== "ready") {
      const previousEntry = this.entries.get(entry.run.id);
      const previous = previousEntry?.workflow ?? entry.workflow;
      const startedAt = previous.startedAt ?? (entry.run.state === "running" ? Date.now() : undefined);
      const endedAt = previous.endedAt ?? (startedAt !== undefined && !active(entry.run) ? Date.now() : undefined);
      // Legacy terminal rows had no dismissal record. Only observe completions made by this version.
      const persistedDock = endedAt !== undefined && previousEntry && active(previousEntry.run) ? true : previous.persistedDock;
      entry = { ...entry, workflow: { ...entry.workflow, startedAt, endedAt, persistedDock } };
    }
    const next = new Map(this.entries);
    next.set(entry.run.id, entry);
    this.writeEntries(next);
    this.entries.set(entry.run.id, entry);
    if (entry.retryOf) this.retries.set(entry.retryOf, entry.run.id);
    if (!entry.workflow) {
      const root = this.rootId(entry);
      this.versions.set(root, randomUUID());
      this.wakeWorkflow(root);
    }
    if (entry.workflow) {
      this.versions.set(entry.run.id, randomUUID());
      this.wakeWorkflow(entry.workflow.request);
    }
  }

  private writeEntries(entries: ReadonlyMap<string, Entry>): void {
    writeFileAtomic(this.file, JSON.stringify({ version: 1, entries: [...entries.values()] }));
  }

  private deliver({ owner, run }: Entry): void {
    if (!run.report) return;
    try { this.owner(owner)?.report(run.id, run.report); } catch { /* The durable report remains available via status and is retried at boot. */ }
  }

  private view(entry: Entry) {
    const { run, scope, expires, requested } = entry;
    const steps = run.plan.steps.map(step => step.access === "read" ? step : {
      ...step, workspaceWrite: pipelineCapabilities(step.engine).workspaceWrite,
    });
    return { pipeline_id: run.id, state: run.state, workspace: scope.path, approval_requested: requested,
      expires_at: expires, plan: { ...run.plan, steps }, steps: run.steps, report: run.report ?? null };
  }
}

function active(run: PipelineRun): boolean {
  return run.state === "running" || run.state === "cancelling" || run.state === "ready";
}

function pipelineAccessLabel(step: ResolvedStep): string {
  if (step.access === "read") return step.engine === "codex" ? "Read only (external MCPs may write)" : "Read only";
  switch (pipelineCapabilities(step.engine).workspaceWrite) {
    case "sandboxed": return "Workspace write (sandboxed)";
    case "unsandboxed": return "Workspace write (no sandbox, auto-approved)";
    case false: return "Workspace write (unavailable)";
  }
}

function pipelineAccessAllowed(step: ResolvedStep): boolean {
  return step.access === "read" || Boolean(pipelineCapabilities(step.engine).workspaceWrite);
}
function pipelinePlanAllowed(run: PipelineRun): boolean { return run.plan.steps.every(pipelineAccessAllowed); }
