import { z } from "zod";

// The pilot refuses text SQLite cannot round-trip without changing its bytes.
const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const sqliteText = (max: number) => z.string().min(1).max(max).refine((value) => !/[\u0000\uD800-\uDFFF]/u.test(value));
const text = sqliteText(8192);
const version = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER - 1);
export const pilotEngines = ["mock", "claude", "codex", "agy"] as const;
const decision = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("reply"), version, text }),
  z.strictObject({ kind: z.literal("approve"), version, decision: z.enum(["allow", "deny"]) }),
]);

export const pilotInput = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("bots") }),
  z.strictObject({ type: z.literal("plugins") }),
  z.strictObject({ type: z.literal("snapshot"), id, before: z.number().int().positive().optional() }),
  z.strictObject({ type: z.literal("create"), id, name: sqliteText(128) }),
  z.strictObject({ type: z.literal("send"), id, requestId: id, text }),
  z.strictObject({ type: z.literal("dispatch"), id, requestId: id, task: text, engine: z.enum(pilotEngines) }),
  z.strictObject({ type: z.literal("decide"), id, decision }),
]);

export type PilotInput = z.infer<typeof pilotInput>;
export type PilotResult = { ok: true; value: unknown } | { ok: false; status: number };

const project = z.object({ id, name: z.string() });
const message = z.object({ id: z.number().int().positive(), role: z.enum(["user", "worker"]), text: z.string() });
const approval = z.object({ id, kind: z.enum(["reply", "approve"]), version, prompt: z.string() });
export const pilotBots = z.array(project);
export const pilotPlugins = z.array(z.object({ pluginId: z.string(), revision: z.string(), version: z.string().optional() }));
export const pilotSnapshot = z.object({
  project,
  messages: z.array(message),
  nextBefore: z.number().int().positive().nullable(),
  workers: z.array(z.object({ id, task: z.string(), status: z.enum(["queued", "running"]) })),
  approvals: z.array(approval),
  halted: z.boolean(),
  permissions: z.object({ reply: z.boolean(), approve: z.boolean() }),
});
export type PilotMessage = z.infer<typeof message>;
export type PilotApproval = z.infer<typeof approval>;
export type PilotSnapshot = z.infer<typeof pilotSnapshot>;
export type PilotEvent =
  | { type: "ready" | "offline" | "refresh" | "plugins" }
  | { type: "changed"; projectIds: string[] };

export interface PilotBridge {
  post(input: PilotInput): Promise<PilotResult>;
  subscribe(listener: (event: PilotEvent) => void): () => void;
  connect(): Promise<void>;
}
