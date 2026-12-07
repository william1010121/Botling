import { NOTE_ASK_MAX, NOTE_ASK_PREFIX, type NoteEvent } from "./pilot-note";
import { z } from "zod";

// The pilot refuses text SQLite cannot round-trip without changing its bytes.
export const pilotId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const sqliteText = (max: number) => z.string().min(1).max(max).refine((value) => !/[\u0000\uD800-\uDFFF]/u.test(value));
const text = sqliteText(8192);
const frameDataFits = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 2048;
export const framePinTextFits = (text: string) => frameDataFits({ text });
export const pilotMachineRequest = z.strictObject({ machineId: pilotId.default("local") });
export type PilotMachine = { id: string; label: string };
export type PilotShellNotice = "incomplete" | "boot-failed";
export type PilotMachines = {
  machines: PilotMachine[]; defaultMachine: string; canRestartCore?: boolean; shellNotice?: PilotShellNotice;
};

export const pilotVersion = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER - 1);
export const pilotEfforts = z.enum(["low", "medium", "high", "xhigh", "max"]);
export const pilotModelId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+\[\]-]{0,199}$/);
const engineOptions = { model: pilotModelId.optional(), effort: pilotEfforts.optional() };
export const pilotEngineModel = z.object({
  id: pilotModelId, name: z.string().min(1).max(200), efforts: z.array(pilotEfforts).max(5),
});
export const pilotEngineModels = z.array(pilotEngineModel).max(200).refine((rows) => new Set(rows.map((row) => row.id)).size === rows.length);
export type PilotEngineModel = z.infer<typeof pilotEngineModel>;
export type PilotEffort = z.infer<typeof pilotEfforts>;
export const pilotComposerEngines = ["claude", "codex", "agy"] as const;
export const pilotEngines = ["mock", ...pilotComposerEngines] as const;
const workerDefaults = {
  defaultWorkerEngine: z.enum(pilotEngines).nullable().optional(),
  defaultWorkerModel: pilotModelId.nullable().optional(),
  defaultWorkerEffort: pilotEfforts.nullable().optional(),
};
const workerDefaultsPatch = z.strictObject(workerDefaults)
  .refine((value) => Object.values(value).some((field) => field !== undefined));
export type PilotWorkerDefaultsPatch = z.infer<typeof workerDefaultsPatch>;
export const pilotPermissionModes = ["ask", "workspace-write", "full"] as const;
export type PilotPermissionMode = typeof pilotPermissionModes[number];
// The core canonicalizes and checks the folder; the pilot only lets an absolute POSIX path through.
export const pilotProjectCwd = sqliteText(4096).refine((value) => value.startsWith("/"));
const projectSettings = {
  name: sqliteText(128).optional(), cwd: pilotProjectCwd.nullable().optional(),
  permissionMode: z.enum(pilotPermissionModes).optional(),
};
export type PilotProjectSettingsPatch = z.infer<z.ZodObject<typeof projectSettings>>;
const decision = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("reply"), version: pilotVersion, text }),
  z.strictObject({ kind: z.literal("approve"), version: pilotVersion, decision: z.enum(["allow", "deny"]) }),
]);

export const pilotPluginId = z.string().max(128).regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/);
export const pilotRevision = z.string().regex(/^[A-Za-z0-9.+-]{1,256}$/);
export const pilotAssetPath = z.string().max(512).regex(/^(?:[\w.-]+\/)*[\w.-]+$/)
  .refine((value) => value.split("/").every((part) => part !== "." && part !== ".."));
const ref = {
  pluginId: pilotPluginId, revision: pilotRevision, contribution: pilotPluginId,
};
const slot = z.enum(["tabs", "chatCards", "pinItems"]);
export const pilotFrameCall = z.strictObject({
  ...ref, slot, type: z.literal("frameCall"), projectId: pilotId, instance: pilotId.optional(), command: pilotPluginId, params: z.json(),
});
export type PilotFrameCall = z.infer<typeof pilotFrameCall>;

export const pilotTarget = z.strictObject({ surfaceId: pilotPluginId, entityId: pilotId.optional() });
export type PilotTarget = z.infer<typeof pilotTarget>;
const duel = z.literal("design-duel-pilot");
const surfaceInputs = [
  z.strictObject({ type: z.literal("surfaceCatalog"), id: pilotId }),
  z.strictObject({ type: z.literal("surfaceGrant"), id: pilotId, pluginId: pilotPluginId,
    revision: pilotRevision, surfaceGranted: z.boolean() }),
  z.strictObject({ type: z.literal("surfaceView"), id: pilotId, target: pilotTarget, before: pilotId.optional() }),
  z.strictObject({ type: z.literal("surfaceOpen"), id: pilotId, target: pilotTarget }),
  z.strictObject({ type: z.literal("surfaceThread"), id: pilotId, target: pilotTarget, before: z.int().positive().optional() }),
  z.strictObject({ type: z.literal("surfaceSend"), id: pilotId, target: pilotTarget, requestId: pilotId, text }),
  z.strictObject({ type: z.literal("duelCreate"), id: pilotId, requestId: pilotId, title: sqliteText(256),
    brief: sqliteText(2048), chatMessageId: z.int().positive().optional() }),
  z.strictObject({ type: z.literal("duelConfirm"), id: pilotId, requestId: pilotId,
    target: pilotTarget.extend({ surfaceId: duel, entityId: pilotId }), expectedVersion: pilotVersion }),
  z.strictObject({ type: z.literal("eventCenter"), id: pilotId, before: z.int().positive().optional() }),
  z.strictObject({ type: z.literal("eventResolve"), id: pilotId, decisionId: pilotId, requestId: pilotId,
    optionId: pilotId, expectedVersion: pilotVersion }),
  z.strictObject({ type: z.literal("routines"), id: pilotId, before: pilotId.optional() }),
  z.strictObject({ type: z.literal("routineControl"), id: pilotId, routineId: pilotId,
    operation: z.enum(["pause", "resume", "cancel"]) }),
] as const;

export type PilotSurfaceInput = z.infer<(typeof surfaceInputs)[number]>;

const validEngineOptions = (input: { engine?: typeof pilotEngines[number]; model?: string; effort?: PilotEffort }) =>
  (!input.model && !input.effort) || (!!input.engine && input.engine !== "mock" &&
    (input.effort !== "max" || input.engine === "claude"));

const sendText = z.string().max(NOTE_ASK_MAX)
  .refine((value) => value.length <= 8192 || NOTE_ASK_PREFIX.test(value))
  .refine((value) => !/[\u0000\uD800-\uDFFF]/u.test(value));

/** Message metadata as Core v5 keeps it (core-v5 http/input.ts `messageMetaInput`): one JSON value per key, each versioned. */
const reaction = z.strictObject({ emoji: z.string().min(1).max(16), actor: z.string().min(1).max(200) });
const metaChoices = z.strictObject({
  options: z.array(z.strictObject({ label: z.string().min(1).max(400), detail: z.string().max(400).optional() })).min(1).max(20),
  chosen: z.int().nonnegative().max(19).nullable().optional(),
  answer: z.string().max(4_000).nullable().optional(),
}).refine(({ options, chosen }) => chosen == null || chosen < options.length);
const metaVersion = z.int().min(0).max(Number.MAX_SAFE_INTEGER - 1);
export const pilotMetaWrite = z.discriminatedUnion("key", [
  z.strictObject({ key: z.literal("replyTo"), version: metaVersion, value: z.int().positive().nullable() }),
  z.strictObject({ key: z.literal("reactions"), version: metaVersion, value: z.array(reaction).max(60) }),
  z.strictObject({ key: z.literal("choices"), version: metaVersion, value: metaChoices.nullable() }),
]).refine(({ value }) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 16_384);
export type PilotMetaWrite = z.infer<typeof pilotMetaWrite>;
const stored = <T extends z.ZodType>(value: T) => z.object({ value, version: pilotVersion });
/** Only the keys this window reads; any other key Core v5 keeps is dropped here (never looked up by name: CS-01). */
export const pilotMessageMeta = z.object({
  // A value this window cannot read is left out rather than failing the whole snapshot.
  replyTo: stored(z.int().positive().nullable()).optional().catch(undefined),
  reactions: stored(z.array(reaction).max(60)).optional().catch(undefined),
  choices: stored(metaChoices.nullable()).optional().catch(undefined),
});
export type PilotMessageMeta = z.infer<typeof pilotMessageMeta>;

/** A routine as Core v5 creates it (core-v5 routines/input.ts `schedule`). */
const routineTask = sqliteText(8192);
const routineBase = { requestId: pilotId, task: routineTask, timezone: z.string().min(1).max(80).optional() };
export const pilotRoutineSchedule = z.discriminatedUnion("kind", [
  z.strictObject({ ...routineBase, kind: z.literal("once"), at: z.iso.datetime({ offset: true }) }),
  z.strictObject({ ...routineBase, kind: z.literal("recurring"), cron: z.string().min(1).max(128) }),
  z.strictObject({ ...routineBase, kind: z.literal("watch"), cron: z.string().min(1).max(128),
    command: z.string().min(1).max(8192).regex(/^[^\r\n\u0000\uD800-\uDFFF]+$/u) }),
]);
export type PilotRoutineSchedule = z.infer<typeof pilotRoutineSchedule>;
/** A routine as Core v5 lists it to the local socket (core-v5 routines/service.ts `view`, with its command). */
export const pilotRoutineRow = z.object({
  id: pilotId, task: z.string(), kind: z.enum(["once", "recurring", "watch"]),
  status: z.enum(["active", "paused", "cancelled", "pending_delivery", "fired", "delivery_uncertain"]),
  at: z.string().nullable(), cron: z.string().nullable(), timezone: z.string(), command: z.string().optional(),
  /** The last occurrence it claimed (ms since 1970). */
  lastDue: z.number().nullable().optional(),
});
export type PilotRoutineRow = z.infer<typeof pilotRoutineRow>;
export const pilotRoutineRows = z.object({ routines: z.array(pilotRoutineRow).max(50), nextBefore: pilotId.nullable() });
export type PilotRoutineRows = z.infer<typeof pilotRoutineRows>;
export const pilotRoutineRuns = z.object({
  runs: z.array(z.object({
    dueAt: z.number(), state: z.enum(["running", "pending", "queued", "quiet", "delivery_uncertain"]),
    outcome: z.string().nullable().optional(), reason: z.string().nullable().optional(),
  })).max(50),
});
export type PilotRoutineRuns = z.infer<typeof pilotRoutineRuns>;
/** What POST /api/bots/:id/attachments answers. */
export const pilotUpload = z.object({
  id: z.uuid(), sha256: z.string().regex(/^[a-f0-9]{64}$/), name: z.string(), mimeType: z.string(), size: z.int().nonnegative(),
});
export type PilotUpload = z.infer<typeof pilotUpload>;

export const pilotInput = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("bots") }),
  // The local operator pins a text note on a plugin's pin contribution, or takes one down (core frame-records).
  z.strictObject({ type: z.literal("framePin"), id: pilotId, ...ref, frameId: pilotId,
    text: sqliteText(1024).refine(framePinTextFits) }),
  // Pins an existing plugin card: same plugin and revision, its own data kept as is, on that plugin's pin contribution.
  z.strictObject({ type: z.literal("framePinCard"), id: pilotId, ...ref, frameId: pilotId, fallback: text,
    data: z.json().refine(frameDataFits) }),
  z.strictObject({ type: z.literal("frameUnpin"), id: pilotId, frameId: pilotId }),
  z.strictObject({ type: z.literal("cancel"), id: pilotId, messageId: z.int().positive() }),
  pilotFrameCall,
  ...surfaceInputs,
  z.strictObject({ type: z.literal("plugins") }),
  z.strictObject({ type: z.literal("reloadPlugins") }),
  z.strictObject({ type: z.literal("executionFolder"), id: pilotId }),
  z.strictObject({ type: z.literal("snapshot"), id: pilotId, before: z.number().int().positive().optional() }),
  z.strictObject({ type: z.literal("create"), id: pilotId, name: sqliteText(128) }),
  z.strictObject({ type: z.literal("workerDefaults"), id: pilotId, patch: workerDefaultsPatch }),
  // Socket-only PATCH /api/bots/:id; the core refuses main and maintainer bots (404) and checks cwd on disk.
  z.strictObject({ type: z.literal("projectSettings"), id: pilotId, ...projectSettings })
    .refine(({ name, cwd, permissionMode }) => [name, cwd, permissionMode].some((field) => field !== undefined)),
  z.strictObject({ type: z.literal("engineModels"), engine: z.enum(pilotEngines) }),
  // `text` may be empty when files go with it (Core v5 takes text, files or both).
  z.strictObject({ type: z.literal("send"), id: pilotId, requestId: pilotId, text: sendText,
    engine: z.enum(pilotEngines).optional(), ...engineOptions,
    attachmentIds: z.array(z.uuid()).min(1).max(16).optional() })
    .refine(validEngineOptions)
    .refine(({ text, attachmentIds = [] }) => (text.length > 0 || attachmentIds.length > 0) && new Set(attachmentIds).size === attachmentIds.length),
  z.strictObject({ type: z.literal("dispatch"), id: pilotId, requestId: pilotId, task: text,
    engine: z.enum(pilotEngines), ...engineOptions }).refine(validEngineOptions),
  z.strictObject({ type: z.literal("decide"), id: pilotId, decision }),
  // Socket-only POST /api/bots/:id/messages/:messageId/meta: compare-and-set one key of a message's metadata.
  z.strictObject({ type: z.literal("messageMeta"), id: pilotId, messageId: z.int().positive(), meta: pilotMetaWrite }),
  z.strictObject({ type: z.literal("subBotReplyClaim"), id: pilotId, messageId: z.int().positive() }),
  z.strictObject({ type: z.literal("subBotCreate"), id: pilotId, childId: pilotId, name: sqliteText(128),
    kind: z.enum(["chat", "discussion"]), task: text.optional(), workerIds: z.array(pilotId).max(20).optional(),
    engine: z.enum(pilotEngines).optional() }),
  z.strictObject({ type: z.literal("subBotClose"), id: pilotId }),
  z.strictObject({ type: z.literal("workerMessage"), id: pilotId, workerId: pilotId, text }),
  z.strictObject({ type: z.literal("workerCancel"), id: pilotId, workerId: pilotId }),
  z.strictObject({ type: z.literal("routineList"), id: pilotId, before: pilotId.optional() }),
  z.strictObject({ type: z.literal("routineCreate"), id: pilotId, schedule: pilotRoutineSchedule }),
  z.strictObject({ type: z.literal("routineHistory"), id: pilotId, routineId: pilotId }),
]);

export const pilotPostRequest = pilotMachineRequest.extend({ input: pilotInput });
export type PilotInput = z.infer<typeof pilotInput>;
export type PilotResult = { ok: true; value: unknown } | { ok: false; status: number };

const project = z.object({
  id: pilotId, name: z.string(), role: z.enum(["main", "maintainer", "project"]).optional(), ...workerDefaults,
  parentId: pilotId.nullish(), subBotKind: z.enum(["chat", "discussion", "workflow"]).nullish(),
  coordinatorEngine: z.enum(pilotEngines).nullish(), pendingSubBotReplies: z.boolean().optional(),
  permissionMode: z.enum(pilotPermissionModes).optional(), cwd: z.string().max(4096).nullable().optional(),
  /** When its newest message was written (ms since 1970); null or absent from a core without message times. */
  latestAt: z.number().nullable().optional(),
});
export const pilotProject = project;
export type PilotProject = z.infer<typeof project>;
const htmlRender = z.strictObject({ id: z.string().regex(/^[a-f0-9]{64}$/), title: z.string().min(1).max(120) });
export const pilotHtmlRenders = z.array(htmlRender).max(8).optional();
export type PilotHtmlRender = z.infer<typeof htmlRender>;
/** One tool call of a turn, as Core v5 tells it (core-v5 engines/adapter.ts `Step`). */
export const pilotStep = z.object({
  id: z.string().min(1).max(200), name: z.string().max(200), detail: z.string().max(10_000).optional(),
  status: z.enum(["running", "done", "failed"]),
});
export type PilotStep = z.infer<typeof pilotStep>;
const message = z.object({
  id: z.number().int().positive(), role: z.enum(["user", "worker", "coordinator"]), text: z.string(), htmlRenders: pilotHtmlRenders,
  /** When it was written (ms since 1970); null for rows from before Core v5 kept times. */
  createdAt: z.number().nullable().optional(),
  /** A worker's report row: the worker it came from. */
  workerId: z.string().max(64).nullable().optional(),
  coordinatorMessageId: z.int().positive().optional(),
  /** A reply's tool calls (local socket only). */
  steps: z.array(pilotStep).max(500).nullable().optional(),
  meta: pilotMessageMeta.optional(),
});
const approval = z.object({ id: pilotId, kind: z.enum(["reply", "approve"]), version: pilotVersion, prompt: z.string() });
export const pilotBots = z.array(project);
const contribution = z.object({
  id: pilotPluginId, title: z.string().max(128).optional(), entry: pilotAssetPath.optional(),
  commands: z.array(pilotPluginId).max(32).optional(),
});
const slots = z.array(contribution).max(128);
export const pilotPlugins = z.array(z.object({
  pluginId: pilotPluginId, revision: pilotRevision, version: z.string().optional(),
  ui: z.object({ tabs: slots, chatCards: slots, pinItems: slots }).optional(),
}));
const frameRecord = z.object({
  ...ref, slot: z.enum(["chatCards", "pinItems"]), id: pilotId, messageId: z.int().positive().nullable(),
  fallback: z.string(), data: z.json(),
});
export type PilotFrameRecord = z.infer<typeof frameRecord>;
export type PilotPlugin = z.infer<typeof pilotPlugins>[number];
const messageId = z.int().positive();
const attachment = z.object({
  id: z.int().nonnegative(), messageId, name: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  mimeType: z.string().max(200).optional(),
});
export type PilotAttachment = z.infer<typeof attachment>;
const coordinator = z.object({
  halted: z.boolean(),
  live: z.object({
    messageId, text: z.string(), tool: z.string().optional(), cancelling: z.boolean(),
    /** The live frame this view holds up to, and the turn's steps (local socket, Core v5 with `liveSteps`). */
    seq: z.int().nonnegative().optional(), steps: z.array(pilotStep).max(500).optional(),
  }).optional(),
  recent: z.array(z.object({ messageId, status: z.enum(["queued", "running", "completed", "failed", "interrupted"]) })),
});
export const pilotSnapshot = z.object({
  project,
  messages: z.array(message),
  subBotReplies: z.array(message.pick({ id: true, text: true, coordinatorMessageId: true })).max(8).optional(),
  nextBefore: z.number().int().positive().nullable(),
  workers: z.array(z.object({
    id: pilotId, task: z.string(), status: z.enum(["queued", "running"]),
    engine: z.enum(pilotEngines).optional(), model: z.string().max(200).nullable().optional(),
  })),
  /** What each running worker does now (local socket). */
  workerLive: z.array(z.object({
    workerId: pilotId, tool: z.string().optional(), text: z.string().optional(), cancelling: z.boolean().optional(),
  })).optional(),
  /** Workers' reports and questions to their owner, newest first (local socket). */
  workerNotes: z.array(z.object({
    id: z.int().positive(), workerId: pilotId, kind: z.enum(["report", "question"]), text: z.string(), createdAt: z.number(),
  })).max(100).optional(),
  approvals: z.array(approval),
  coordinator: coordinator.optional(),
  cards: z.array(frameRecord).optional(),
  pins: z.array(frameRecord).optional(),
  attachments: z.array(attachment).optional(),
  rehearsal: z.object({ waitingCount: z.int().nonnegative() }).optional(),
  /** How much of each engine's limit is used (0…1), when the core has a reading; no key means no reading. */
  engineUsage: z.partialRecord(z.enum(pilotEngines), z.number().min(0).max(1)).optional(),
  halted: z.boolean(),
  permissions: z.object({ reply: z.boolean(), approve: z.boolean() }),
});
export type PilotMessage = z.infer<typeof message>;
export type PilotApproval = z.infer<typeof approval>;
export type PilotSnapshot = z.infer<typeof pilotSnapshot>;
/** One `live` SSE frame of a running turn (Core v5 `/api/events?live=1`, local socket only). */
export const pilotLiveFrame = z.object({
  projectId: pilotId, lane: z.literal("coordinator"), id: messageId, seq: z.int().positive(),
  textDelta: z.string().optional(), steps: z.array(pilotStep).max(500).optional(), removed: z.array(z.string().max(200)).max(500).optional(),
});
export type PilotLiveFrame = z.infer<typeof pilotLiveFrame>;

export const CORE_STARTUP_FAILED = "Core v5 startup failed: ";

export type PilotEvent =
  | { type: "note"; note: NoteEvent }
  | { type: "ready"; surfaces?: true }
  | { type: "offline"; reason?: string }
  | { type: "refresh" | "plugins" }
  | { type: "changed"; projectIds: string[] };

export type PilotMachineEvent = PilotEvent & { machineId: string };

export interface PilotBridge {
  post(input: PilotInput, machineId?: string): Promise<PilotResult>;
  subscribe(listener: (event: PilotMachineEvent) => void): () => void;
  connect(machineId?: string): Promise<void>;
  machines(): Promise<PilotMachines>;
  openExternal?(url: string): Promise<void>;
  pilotReloadUi(): Promise<void>;
  pilotRestartCore(): Promise<void>;
  pilotRestartApp(): Promise<void>;
}
