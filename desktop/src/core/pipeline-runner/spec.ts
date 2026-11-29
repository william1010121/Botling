import { z } from "zod";
import { EFFORTS_BY_ENGINE } from "../../contract/efforts";
import type { DiscoveredModel, ModelDiscovery, ModelEngine } from "../../contract/model-discovery";

const engines = ["claude", "codex", "agy"] as const;
const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const stepSchema = z.object({
  id: identifier,
  model: z.string().trim().min(1).max(220),
  effort: identifier.optional(),
  task: z.string().trim().min(1).max(4_000),
  needs: z.array(identifier).max(16).default([]),
  access: z.enum(["read", "write"]).default("read"),
  monitor: z.object({ maxMinutes: z.number().int().min(1).max(30), stopOn: z.literal("task-terminal") }).strict().optional(),
}).strict();
const specSchema = z.object({ version: z.literal(1), steps: z.array(stepSchema).min(1).max(16), report: identifier.optional() }).strict();

export type PipelineSpec = z.output<typeof specSchema>;
type Step = PipelineSpec["steps"][number];
const resolvedStep = stepSchema.extend({
  engine: z.enum(engines), model: z.string().regex(/^(?!-)[A-Za-z0-9_.:/-]{1,200}$/),
  effort: identifier.nullable(),
});
export const pipelinePlanSchema = specSchema.extend({ steps: z.array(resolvedStep).min(1).max(16) });
export type PipelinePlan = z.output<typeof pipelinePlanSchema>;
export type ResolvedStep = PipelinePlan["steps"][number];
export type Discover = (engine: ModelEngine) => Promise<ModelDiscovery>;

const aliases = new Map<string, { engine: ModelEngine; id: string }>([
  ["neon", { engine: "agy", id: "gemini-4-neon-high" }],
  ["sol", { engine: "codex", id: "gpt-6-sol" }],
  ["claude sonnet", { engine: "claude", id: "sonnet" }],
  ["codex 6.2 sol", { engine: "codex", id: "gpt-6.2-sol" }],
]);

export function validateGraph(steps: Pick<Step, "id" | "needs" | "monitor" | "access">[], report?: string) {
  const byId = new Map(steps.map(step => [step.id, step]));
  if (byId.size !== steps.length) throw new Error("Pipeline step IDs must be unique.");
  const visited = new Set<string>();
  const visiting = new Set<string>();
  function visit(id: string) {
    const step = byId.get(id);
    if (!step) throw new Error(`Unknown pipeline dependency "${id}".`);
    if (visiting.has(id)) throw new Error(`Pipeline dependency cycle at "${id}".`);
    if (visited.has(id)) return;
    if (new Set(step.needs).size !== step.needs.length) throw new Error(`Duplicate dependency in "${id}".`);
    visiting.add(id);
    step.needs.forEach(visit);
    visiting.delete(id);
    visited.add(id);
  }
  for (const step of steps) {
    if (step.monitor && step.access !== "write") throw new Error("Task monitoring requires a workspace write step.");
    visit(step.id);
  }
  if (report) {
    if (byId.get(report)?.access !== "read") throw new Error("The designated report step must exist and be read only.");
    visited.clear();
    visit(report);
    if (visited.size !== steps.length) throw new Error("The designated report step must depend on all other steps.");
  }
}

const normalized = (text: string) => text.toLowerCase().replace(/[\s_.-]+/g, " ").trim();

function modelQuery(input: string) {
  const prefix = engines.find(engine => input.startsWith(`${engine}:`));
  const text = prefix ? input.slice(prefix.length + 1).trim() : input;
  const alias = aliases.get(normalized(text));
  return { prefix, text, alias: alias && (!prefix || alias.engine === prefix) ? alias : undefined };
}

type Choice = { engine: ModelEngine; model: DiscoveredModel };
function resolve(step: Step, catalog: Choice[]): ResolvedStep {
  const { prefix, text, alias } = modelQuery(step.model);
  const choices = prefix ? catalog.filter(choice => choice.engine === prefix) : catalog;
  const exact = choices.filter(choice => choice.model.id === text);
  const matches = exact.length ? exact : alias
    ? choices.filter(choice => choice.engine === alias.engine && choice.model.id === alias.id)
    : choices.filter(choice => normalized(choice.model.name) === normalized(text));
  if (matches.length !== 1) throw new Error(`Model for "${step.id}" is ${matches.length ? "ambiguous" : "unavailable"}. Supply an advertised engine:model ID.`);
  const { engine, model } = matches[0]!;
  if (step.effort && (!model.efforts?.includes(step.effort) || !(EFFORTS_BY_ENGINE[engine] as readonly string[]).includes(step.effort))) throw new Error(`Unsupported reasoning effort for "${step.id}".`);
  return { ...step, engine, model: model.id, effort: step.effort ?? null };
}

export async function preflightPipeline(input: unknown, discover: Discover): Promise<PipelinePlan> {
  const parsed = specSchema.safeParse(input);
  if (!parsed.success) {
    const path = parsed.error.issues[0]?.path.join(".");
    throw new Error(`Invalid pipeline specification${path ? ` at ${path}` : ""}.`);
  }
  if (Buffer.byteLength(JSON.stringify(parsed.data), "utf8") > 16_000) throw new Error("Pipeline specification exceeds 16 KB.");
  const { steps } = parsed.data;
  validateGraph(steps, parsed.data.report);
  const required = new Set(steps.flatMap(step => {
    const { prefix } = modelQuery(step.model);
    return prefix ? [prefix] : [...engines];
  }));
  const catalog = (await Promise.all([...required].map(async engine => {
    const found = await discover(engine);
    return found.status === "ready" ? found.models.map(model => ({ engine, model })) : [];
  }))).flat();
  return pipelinePlanSchema.parse({ ...parsed.data, steps: steps.map(step => resolve(step, catalog)) });
}
