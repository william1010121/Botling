import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { ModelDiscovery, ModelEngine } from "../../contract/model-discovery";
import { pipelineCapabilities } from "../agent/pipeline-access";
import { writeFileAtomic } from "../durable/atomic";
import type { WorkerCore, WorkerLedgerRecord } from "../worker-core";
import { monitorStateSchema, type MonitorEvent } from "./monitor";
import { pipelineText } from "./report";
import { PipelineRunner, pipelineRun, type PipelineRun } from "./runner";
import { pipelineScope } from "./scope";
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
  }).strict()).min(1).max(16),
  report: z.string().optional(),
}).strict();
const savedEntry = z.object({
  owner: z.string(), scope: z.object({ path: z.string(), identity: z.string() }).strict(),
  expires: z.number().finite(), requested: z.boolean(), run: savedRun,
}).strict();
type Entry = z.output<typeof savedEntry>;
type Scope = Entry["scope"];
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

export class PipelineService {
  private readonly entries = new Map<string, Entry>();
  private readonly runners = new Map<string, PipelineRunner>();
  private readonly cards = new Map<string, Card>();
  private readonly deadlines = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly file: string;
  private accepting = false;

  constructor(private readonly dataDir: string, private readonly owner: (id: string) => PipelineOwner | undefined) {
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
      for (const { run } of saved) {
        validateGraph(run.plan.steps, run.plan.report);
        if (run.steps.length !== run.plan.steps.length || run.steps.some((row, i) => row.id !== run.plan.steps[i]?.id ||
              (row.monitor && (!run.plan.steps[i]?.monitor || (row.state === "done" && !row.monitor.reason)))) ||
            new Set(run.steps.map(row => row.workerId)).size !== run.steps.length) throw new Error();
      }
    } catch { throw new Error("Pipeline state could not be validated."); }
    for (const entry of saved) this.entries.set(entry.run.id, entry);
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

  async tool(owner: string, name: PipelineTool, args: Record<string, unknown>, stillCaller: () => boolean): Promise<unknown> {
    if (!this.accepting || !stillCaller()) throw new Error("Pipeline tools require an active coordinator.");
    if (name === "app_pipeline_preflight") {
      if (!Object.hasOwn(args, "spec") || Object.keys(args).length !== 1) throw new Error("Supply only the pipeline spec.");
      const scope = this.scope(owner);
      const plan = await preflightPipeline(args.spec, engine => this.requireOwner(owner).models(engine));
      if (!this.accepting || !stillCaller()) throw new Error("The coordinator changed during preflight.");
      this.assertScope(owner, scope);
      if (plan.steps.some(step => !pipelineAccessAllowed(step))) throw new Error("The selected engine cannot write within a pipeline workspace.");
      const run = pipelineRun(plan);
      const entry = { owner, scope, run, expires: Date.now() + PLAN_LIFETIME, requested: false };
      this.persist(entry);
      this.expire(entry);
      return this.view(entry);
    }
    const parsed = z.object({ pipeline_id: token }).strict().safeParse(args);
    if (!parsed.success) throw new Error("A valid pipeline_id is required.");
    const entry = this.entries.get(parsed.data.pipeline_id);
    if (!entry || entry.owner !== owner) throw new Error("Unknown pipeline_id.");
    if (name === "app_pipeline_run") {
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
    await Promise.all([...this.entries.values()].filter(entry => entry.owner === owner && active(entry.run)).map(entry => {
      this.dismiss(entry.run.id, "Pipeline owner removed");
      return this.runner(entry).cancel();
    }));
  }

  async close(): Promise<void> {
    this.accepting = false;
    for (const timer of this.deadlines.values()) clearTimeout(timer);
    this.deadlines.clear();
    await Promise.all([...this.runners.values()].map(runner => runner.close()));
  }

  private scope(owner: string) { return pipelineScope(this.requireOwner(owner).folder(), this.dataDir); }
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
    const fields = entry.run.plan.steps.map(step =>
      `${step.id} · ${step.engine}:${step.model}${step.effort ? ` (${step.effort})` : ""} · ${pipelineAccessLabel(step)}` +
      (step.needs.length ? ` · waits for ${step.needs.join(", ")}` : "") +
      (step.monitor ? ` · monitor up to ${step.monitor.maxMinutes} minutes, stops when task ends` : "") +
      `\n  ${JSON.stringify(step.task)}`);
    const details = [`Workspace: ${JSON.stringify(entry.scope.path)}`, ...fields].join("\n");
    const card = this.requireOwner(entry.owner).approve(`Pipeline approval\n\n${pipelineText(details)}`, allow => {
      const current = this.entries.get(id);
      if (!this.accepting || !current || current.run.state !== "ready" || !current.requested || !this.cards.has(id)) return;
      this.dismiss(id, allow ? "Approved" : "Declined");
      if (current.expires <= Date.now()) return this.refuse(current, "expired");
      if (!allow) return this.refuse(current, "denied");
      try { this.assertScope(current.owner, current.scope); }
      catch { return this.refuse(current, "denied"); }
      this.runner(current).start();
    });
    this.cards.set(id, card);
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
    const next = new Map(this.entries);
    next.set(entry.run.id, entry);
    writeFileAtomic(this.file, JSON.stringify({ version: 1, entries: [...next.values()] }));
    this.entries.set(entry.run.id, entry);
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
  if (step.access === "read") return "Read only";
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
