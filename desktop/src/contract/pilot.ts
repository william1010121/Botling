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
  z.strictObject({ type: z.literal("snapshot"), id: pilotId, before: z.number().int().positive().optional() }),
  z.strictObject({ type: z.literal("create"), id: pilotId, name: sqliteText(128) }),
  z.strictObject({ type: z.literal("workerDefaults"), id: pilotId, patch: workerDefaultsPatch }),
  // Socket-only PATCH /api/bots/:id; the core refuses main and maintainer bots (404) and checks cwd on disk.
  z.strictObject({ type: z.literal("projectSettings"), id: pilotId, ...projectSettings })
    .refine(({ name, cwd, permissionMode }) => [name, cwd, permissionMode].some((field) => field !== undefined)),
  z.strictObject({ type: z.literal("engineModels"), engine: z.enum(pilotEngines) }),
  z.strictObject({ type: z.literal("send"), id: pilotId, requestId: pilotId, text,
    engine: z.enum(pilotEngines).optional(), ...engineOptions }).refine(validEngineOptions),
  z.strictObject({ type: z.literal("dispatch"), id: pilotId, requestId: pilotId, task: text,
    engine: z.enum(pilotEngines), ...engineOptions }).refine(validEngineOptions),
  z.strictObject({ type: z.literal("decide"), id: pilotId, decision }),
]);

export const pilotPostRequest = pilotMachineRequest.extend({ input: pilotInput });
export type PilotInput = z.infer<typeof pilotInput>;
export type PilotResult = { ok: true; value: unknown } | { ok: false; status: number };

const project = z.object({
  id: pilotId, name: z.string(), role: z.enum(["main", "maintainer", "project"]).optional(), ...workerDefaults,
  permissionMode: z.enum(pilotPermissionModes).optional(), cwd: z.string().max(4096).nullable().optional(),
});
export const pilotProject = project;
export type PilotProject = z.infer<typeof project>;
const htmlRender = z.strictObject({ id: z.string().regex(/^[a-f0-9]{64}$/), title: z.string().min(1).max(120) });
export const pilotHtmlRenders = z.array(htmlRender).max(8).optional();
export type PilotHtmlRender = z.infer<typeof htmlRender>;
const message = z.object({ id: z.number().int().positive(), role: z.enum(["user", "worker", "coordinator"]), text: z.string(), htmlRenders: pilotHtmlRenders });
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
});
export type PilotAttachment = z.infer<typeof attachment>;
const coordinator = z.object({
  halted: z.boolean(),
  live: z.object({ messageId, text: z.string(), tool: z.string().optional(), cancelling: z.boolean() }).optional(),
  recent: z.array(z.object({ messageId, status: z.enum(["queued", "running", "completed", "failed", "interrupted"]) })),
});
export const pilotSnapshot = z.object({
  project,
  messages: z.array(message),
  nextBefore: z.number().int().positive().nullable(),
  workers: z.array(z.object({ id: pilotId, task: z.string(), status: z.enum(["queued", "running"]) })),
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
export type PilotEvent =
  | { type: "ready"; surfaces?: true }
  | { type: "offline" | "refresh" | "plugins" }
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
