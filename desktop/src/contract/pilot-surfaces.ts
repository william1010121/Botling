import { z } from "zod";
import { pilotAssetPath, pilotHtmlRenders, pilotId, pilotPluginId, pilotRevision, pilotTarget, pilotVersion } from "./pilot";

export const noteContribution = "botling.note.tab";
export const researchSurface = "research-os";
export const duelSurface = "design-duel-pilot";

const seq = z.int().positive();
const stamp = z.int().min(0).max(8_640_000_000_000_000);
const projectId = pilotId;
const subject = { projectId, surfaceId: pilotPluginId };
export const surfaceRoute = pilotTarget.extend({ projectId });
const reference = z.union([
  pilotTarget.required().extend({ version: pilotVersion.optional(), available: z.literal(true) }),
  z.strictObject({ available: z.literal(false) }),
]);
const jobStatus = z.enum(["queued", "running", "completed", "interrupted", "failed"]);
const job = z.object({
  workerId: pilotId, status: jobStatus, exitPending: z.boolean(),
});
const notice = z.object({
  summary: z.string().optional(), gate: pilotId.optional(), decisionId: pilotId.optional(),
  status: z.string().optional(), state: pilotId.optional(), evidence: z.array(reference).optional(),
  outcome: z.object({ optionId: pilotId }).nullable().optional(),
});
const observation = z.object({
  key: z.string(), producer: z.string(), conflict: z.boolean(), stale: z.boolean(),
  payload: z.object({
    runId: pilotId, metric: pilotId, cohort: pilotId, observedAt: stamp, done: z.int().nonnegative(),
    total: seq, evidence: reference,
  }),
});
const entity = z.object({
  ...subject, id: pilotId, version: pilotVersion, data: z.json(), stale: z.boolean(),
  refs: z.array(reference).max(8), observations: z.array(observation).max(100),
  command: job.extend({ report: z.string().nullable() }).optional(),
  milestone: z.object({ recordedAt: stamp, payload: notice }).optional(),
  blocker: z.object({ recordedAt: stamp, payload: notice }).optional(),
});
export const workstreamData = z.object({
  kind: z.literal("workstream"), title: z.string(), outcome: z.string(),
  status: z.enum(["decision", "running", "waiting", "ready"]), dependsOn: z.array(pilotId),
  deliverableIds: z.array(pilotId), owner: z.string(), priority: z.enum(["required", "normal"]),
  source: z.string(), observedAt: stamp, blocker: z.string().optional(), chartRule: pilotId.optional(),
  resources: z.array(z.object({
    host: pilotId, kind: z.enum(["GPU", "CPU"]), device: pilotId, occupant: z.string(), observedAt: stamp,
  })),
});
export const duelData = z.object({
  kind: z.literal("duel"), title: z.string(), brief: z.string(), status: z.enum(["plan", "confirmed"]),
});
export const surfaceCatalog = z.array(z.object({
  surfaceId: pilotPluginId, title: z.string(), granted: z.boolean(), schemaVersion: pilotVersion, revision: pilotRevision.optional(),
  view: z.discriminatedUnion("kind", [z.object({ kind: z.literal("chat") }), z.object({
    kind: z.literal("frame"), pluginId: pilotPluginId, revision: pilotRevision, slot: z.literal("tabs"),
    contribution: pilotPluginId, entry: pilotAssetPath,
  })]).optional(),
}));
export const surfaceView = z.object({
  route: surfaceRoute, state: z.array(entity).max(50), nextBefore: pilotId.nullable(),
  links: z.array(z.object({ seq, entityId: pilotId.nullable(), summary: z.string().optional(),
    refs: z.array(reference).max(8) })).max(100),
});
export const surfaceThread = z.object({
  route: surfaceRoute, nextBefore: seq.nullable(),
  execution: z.enum(["available", "thread-unavailable", "verified-engine-required"]),
  messages: z.array(job.extend({ sequence: seq, text: z.string(), reply: z.string().nullable(),
    entityId: pilotId.nullable(), htmlRenders: pilotHtmlRenders })).max(100),
});
export const surfaceDecision = z.object({
  ...subject, entityId: pilotId, id: pilotId, gate: pilotId, version: pilotVersion,
  requestedAt: stamp, dueAt: stamp.nullable(), status: z.enum([
    "pending", "approved", "rejected", "expired", "withdrawn", "superseded",
  ]),
  evidence: z.array(reference).max(8),
  options: z.array(z.object({ id: pilotId, label: z.string(), result: z.enum(["approved", "rejected"]) })).min(2).max(8),
});
export const eventCenter = z.object({
  projectId, cursor: z.int().nonnegative(), nextBefore: seq.nullable(),
  entries: z.array(z.object({
    ...subject, entityId: pilotId.nullable(), kind: z.string(), priority: z.literal([0, 1, 2]),
    seq, deliveryId: pilotId, count: seq, recordedAt: stamp,
    severity: z.enum(["urgent", "critical"]).optional(), payload: notice,
  })).max(100),
  pending: z.array(surfaceDecision.extend({ status: z.literal("pending") })).max(128),
});
export const routine = z.object({
  id: pilotId, task: z.string(), kind: z.enum(["once", "recurring", "watch"]),
  status: z.enum(["active", "paused", "cancelled", "pending_delivery", "fired", "delivery_uncertain"]),
  at: z.iso.datetime().nullable(), cron: z.string().nullable(), timezone: z.string(),
});
export const routineList = z.object({ routines: z.array(routine).max(50), nextBefore: pilotId.nullable() });
export const duelReceipt = z.object({
  requestId: pilotId, target: pilotTarget.required(), entityVersion: pilotVersion,
  status: z.enum(["created", "queued"]),
});
export const threadReceipt = z.object({ id: pilotId, status: jobStatus });

export type SurfaceRoute = z.infer<typeof surfaceRoute>;
export type SurfaceCatalog = z.infer<typeof surfaceCatalog>;
export type SurfaceEntity = z.infer<typeof entity>;
export type SurfaceThread = z.infer<typeof surfaceThread>;
export type EventCenterSnapshot = z.infer<typeof eventCenter>;
