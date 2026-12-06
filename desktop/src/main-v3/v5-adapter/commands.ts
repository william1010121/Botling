// The v3 contract's commands → Core v5 (plan §4, Phases 1 and 2A): chat history, send / stop / await, approvals, models,
// a bot's engine choices, app settings and the permission mode (`PATCH /api/bots/:id`), link checks; input-box files
// (uploaded at once, sent by id), a line's files, reactions, replies and question buttons (message metadata, compare-and-set),
// workers (stop, view, settle) and routines. `chat.snapshot` is the client's (it reads the mirror). A command not listed
// answers `forbidden` naming the phase that wires it, so nothing pretends to work.
import {
  type BotSettingsView, type Command, type CommandType, type MessageView, type PendingFileView, type PluginsView,
  type ResultOf, type RoutineView, type SettingsChange, type SettingsView, type WireError,
} from "../../contract";
import { attachmentURL } from "../../contract/attachment-url";
import type { DiscoveredModel, ModelDiscovery } from "../../contract/model-discovery";
import {
  pilotEngineModels, pilotId, pilotModelId, type PilotEffort, type PilotInput, type PilotMessageMeta, type PilotMetaWrite, type PilotProject, type PilotResult,
  type PilotRoutineRows, type PilotRoutineRuns, type PilotRoutineSchedule, type PilotSnapshot, type PilotUpload,
} from "../../contract/pilot";
import { filePath } from "../../core/page-preview";
import { errorText } from "../../core/error-text";
import type { LocalStore, BotChoices } from "./local-store";
import type { BotTrack, PendingFile, SyncHost } from "./sync";
import {
  ALLOW_INDEX, DENY_INDEX, approvalIdOf, approvalView, approvalViewId, cleanFileName, type AttachmentView, fileKind, fileRefOf, numericIdOf, routineTime,
  routineView, turnMessageOf, typeByName, uploadType, workerView, type HeadEngine, type WatchRun,
} from "./views";

export type Answer = { ok: true; result: unknown } | { ok: false; error: WireError };

export interface CommandHost {
  post(input: PilotInput): Promise<PilotResult>;
  track(botId: string): BotTrack | undefined;
  tracks(): Iterable<BotTrack>;
  readonly store: LocalStore;
  readonly sync: SyncHost;
  refresh(botId: string): Promise<void>;
  /** Resolves with the turn's status once it is no longer queued or running (undefined: Core v5 does not know it). */
  awaitTurn(botId: string, messageId: number): Promise<string | undefined>;
  newId(): string;
  /** A bot's row changed here (unread, heads): tell it. */
  tellRow(botId: string): void;
  /** Approvals being answered now (`<bot>\u0000<approval>`), so a double tap sends one decision (CS-11). */
  readonly answering: Set<string>;
  /** Runs `work` after every earlier one given here has settled (settings changes, one at a time). */
  serial<T>(work: () => Promise<T>): Promise<T>;
  /** Uploads a file for a later message (POST /api/bots/:id/attachments). */
  upload(botId: string, file: { name: string; mimeType: string; bytes: Buffer }): Promise<PilotResult>;
  /** A line's file from Core v5 (GET /api/bots/:id/attachments/:message/:position). */
  download(botId: string, messageId: number, position: number): Promise<{ ok: true; bytes: Buffer } | { ok: false; status: number }>;
  /** Keeps bytes in the window's file cache and gives its path (null: no cache folder). */
  keepFile(bytes: Buffer, type: string): string | null;
  /** A file the main process's picker chose (`files.add`): its bytes, at most `limit` (throws when it is not a readable file). */
  readFile(path: string, limit: number): { name: string; bytes: Buffer };
  /** The bot's routines were listed in this window (as `view`): they are read again (`routines.updated`) when the bot changes. */
  watchRoutines(botId: string, view: ResultOf<"routines.list">): void;
}

/** Core v5 takes at most this much text in one message until C2 raises it to v3's 100,000. */
export const CORE_TEXT_LIMIT = 8_192;
/** Core v5's limits on files (core-v5 db/attachments.ts, http/input.ts): 16 MiB in all, 16 to a message. */
export const FILE_BYTES_LIMIT = 16 * 1024 * 1024;
export const FILES_PER_MESSAGE = 16;
const HISTORY_PAGES = 20;
const SQLITE_UNSAFE = /[\u0000\uD800-\uDFFF]/u;

export const EMPTY_PLUGINS: PluginsView = {
  plugins: [], broken: [], host: { running: false, problem: "Plugins are not wired to Core v5 yet (Phase 1.6 / 2)." }, secretsProblem: null,
};
export const EMPTY_WAITING = { items: [], doing: {} };

const ok = (result: unknown): Answer => ({ ok: true, result });
const fail = (code: WireError["code"], message: string): Answer => ({ ok: false, error: { code, message: message.slice(0, 2_000) } });

function statusError(status: number, what: string): Answer {
  const code = status === 400 || status === 413 ? "bad_request" : status === 403 ? "forbidden" : status === 404 ? "not_found"
    : status === 409 ? "conflict" : status === 503 ? "core_unavailable" : "internal";
  return fail(code, `${what}: Core v5 answered ${status}.`);
}

/** Commands this adapter does not answer yet, and the plan phase that wires them. */
function phaseOf(type: CommandType): string {
  if (type === "bots.create" || type === "bots.remove" || type === "projects.add" || type === "heads.set" || type === "heads.answerWith") return "1.5";
  if (type.startsWith("plugins.") || type === "plugin.grant") return "1.6 / 2";
  if (type.startsWith("workflow.") || type.startsWith("subbot.") || type === "handoff.stop" || type === "rounds.stop") return "2b";
  return "2";
}

export function unwired(type: CommandType): Answer {
  return fail("forbidden", `${type} is not wired to Core v5 yet (Phase ${phaseOf(type)}).`);
}

const STATIC: Partial<Record<CommandType, () => unknown>> = {
  "boot.commit": () => ({}),
  "plugins.list": () => EMPTY_PLUGINS,
  "plugins.web": () => ({ specs: [] }),
  "plugins.loaded": () => ({}),
  "plugins.failed": () => ({}),
  "plugins.notice": () => ({}),
  "waiting.list": () => EMPTY_WAITING,
};

export async function answerCommand(cmd: Command, host: CommandHost): Promise<Answer> {
  const fixed = Object.hasOwn(STATIC, cmd.type) ? STATIC[cmd.type] : undefined;
  if (fixed) return ok(fixed());
  switch (cmd.type) {
    case "chat.history": return history(cmd, host);
    case "chat.send": return send(cmd, host);
    case "chat.read": return read(cmd.botId, host);
    case "turn.stop": return stop(cmd, host);
    case "turn.await": return awaitTurn(cmd, host);
    case "chat.choose": return choose(cmd, host);
    case "chat.answer": return answer(cmd, host);
    case "engine.models": return models(cmd.engine, host).then((discovery) => ok(discovery));
    case "codex.models": return models("codex", host).then((discovery) => ok({ models: discovery.models }));
    case "bot.settings": return botSettings(cmd.botId, host);
    case "bot.configure": return configure(cmd, host);
    case "settings.get": return ok(host.store.settings());
    case "settings.set": return setSetting(cmd.change, host);
    case "link.authorize": return authorize(cmd, host);
    case "files.data": return addData(cmd, host);
    case "files.add": return addPaths(cmd, host);
    case "files.remove": return removeFile(cmd, host);
    case "attachment.file": return attachmentFile(cmd, host);
    case "chat.react": return react(cmd, host);
    case "agent.stop": return stopWorker(cmd, host);
    case "subagent.view": return viewWorker(cmd, host);
    case "subagent.settle": return settleWorker(cmd, host);
    case "worker.cwd": return workerCwd(cmd, host);
    case "routines.list": return listRoutines(cmd.botId, host);
    case "routines.change": return changeRoutine(cmd, host);
    default: return unwired(cmd.type);
  }
}

type Of<T extends CommandType> = Extract<Command, { type: T }>;

function trackOr(botId: string, host: CommandHost): BotTrack | Answer {
  return host.track(botId) ?? fail("not_found", `No bot ${JSON.stringify(botId)} on Core v5.`);
}
const isAnswer = (value: unknown): value is Answer => typeof value === "object" && value !== null && "ok" in value;

/** The v5 message a view id stands for: a plain id, or an alias (a pending line's echo, a landed reply). */
function v5IdOf(track: BotTrack, viewId: string): number | null {
  const plain = numericIdOf(viewId);
  if (plain !== null) return plain;
  for (const [id, view] of track.views) if (view === viewId) return id;
  return null;
}

async function history(cmd: Of<"chat.history">, host: CommandHost): Promise<Answer> {
  const track = trackOr(cmd.botId, host);
  if (isAnswer(track)) return track;
  let before = v5IdOf(track, cmd.before) ?? Math.min(...track.views.keys());
  if (!Number.isSafeInteger(before) || before <= 1) return ok({ messages: [], hasMore: false, older: 0, found: false } satisfies ResultOf<"chat.history">);
  const pages: MessageView[][] = [];
  let hasMore = false;
  let found = cmd.until === undefined;
  for (let page = 0; page < HISTORY_PAGES; page += 1) {
    const result = await host.post({ type: "snapshot", id: cmd.botId, before });
    if (!result.ok) return statusError(result.status, "chat.history");
    const snapshot = result.value as PilotSnapshot;
    track.takeAttachments(snapshot.attachments ?? []);
    pages.unshift(snapshot.messages.map((message) => {
      const id = track.views.get(message.id) ?? String(message.id);
      track.views.set(message.id, id);
      return track.lineOf(message, id, host.sync.now);
    }));
    hasMore = snapshot.nextBefore !== null;
    if (!found && pages[0]!.some((message) => message.id === cmd.until)) found = true;
    if (found || snapshot.nextBefore === null) break;
    before = snapshot.nextBefore;
  }
  return ok({ messages: pages.flat(), hasMore, older: 0, found } satisfies ResultOf<"chat.history">);
}

/** The model and effort a bot sends with `engine` (its saved choices; dropped when Core v5 would refuse them). */
export function engineChoice(choices: BotChoices, engine: HeadEngine): { model?: string; effort?: PilotEffort } {
  const model = engine === "claude" ? choices.model : engine === "codex" ? choices.codexModel : choices.agyModel;
  const effort = choices.efforts?.[engine] ?? choices.effort ?? undefined;
  return {
    ...(model && pilotModelId.safeParse(model).success ? { model } : {}),
    ...(effort && (effort !== "max" || engine === "claude") ? { effort } : {}),
  };
}

async function send(cmd: Of<"chat.send">, host: CommandHost): Promise<Answer> {
  const track = trackOr(cmd.botId, host);
  if (isAnswer(track)) return track;
  if (cmd.to === "both") return fail("forbidden", "Answering with both heads is not wired to Core v5 yet (Phase 2b, C12).");
  const files = track.files.slice(0, FILES_PER_MESSAGE);
  if (!cmd.text.trim() && !files.length) return fail("bad_request", "Nothing to send.");
  // The line answered must be a stored row (a reply still streaming has none yet): checked before anything is sent.
  const replyTo = cmd.replyTo === undefined ? null : v5IdOf(track, cmd.replyTo);
  if (cmd.replyTo !== undefined && replyTo === null) return fail("bad_request", "That line is not stored on Core v5 yet; reply once it has finished.");
  if (cmd.text.length > CORE_TEXT_LIMIT) {
    const limit = CORE_TEXT_LIMIT.toLocaleString("en");
    return fail("bad_request", `Core v5 takes at most ${limit} characters in one message for now (this one has ${cmd.text.length.toLocaleString("en")}).`);
  }
  if (SQLITE_UNSAFE.test(cmd.text)) return fail("bad_request", "The message has a character Core v5 cannot keep (a NUL or a lone surrogate).");
  const primary = host.store.primaryOf(cmd.botId);
  const engine = cmd.to ?? (primary.chosen ? primary.engine : undefined);
  const choice = engine ? engineChoice(host.store.choicesOf(cmd.botId), engine) : {};
  const viewId = `fe-p-${host.newId()}`;
  const preview = replyTo === null ? null : track.texts.get(replyTo) ?? null;
  // The line shows at once; the row Core v5 echoes keeps its id (sync.ts), so it never flickers.
  track.pending.push({ viewId, text: cmd.text });
  host.sync.emit({ type: "message.added", botId: cmd.botId, message: {
    id: viewId, role: "user", text: cmd.text, time: track.timeOf(viewId, host.sync.now),
    ...(files.length ? { attachments: files.map((file) => pendingAttachment(cmd.botId, file)) } : {}),
    ...(cmd.replyTo !== undefined ? { replyTo: cmd.replyTo, replyPreview: preview } : {}),
  } });
  const result = await host.post({
    type: "send", id: cmd.botId, requestId: `v5a-${host.newId()}`, text: cmd.text,
    ...(engine ? { engine, ...choice } : {}),
    ...(files.length ? { attachmentIds: files.map((file) => file.attachmentId) } : {}),
  });
  if (!result.ok) {
    // Not sent: the line goes, and the words stay in the input box (the composer keeps them on a refusal).
    const at = track.pending.findIndex((line) => line.viewId === viewId);
    if (at >= 0) {
      track.pending.splice(at, 1);
      host.sync.emit({ type: "message.removed", botId: cmd.botId, messageId: viewId });
    }
    return statusError(result.status, "Not sent");
  }
  if (files.length) {
    // Sent: these files leave the input box (others added meanwhile stay).
    const sent = new Set(files.map((file) => file.id));
    for (let at = track.files.length - 1; at >= 0; at -= 1) if (sent.has(track.files[at]!.id)) track.files.splice(at, 1);
    host.sync.emit({ type: "files.updated", botId: cmd.botId, files: track.files.map(pendingView) });
  }
  const stored = (result.value as { id?: number } | null)?.id;
  if (replyTo !== null && typeof stored === "number") {
    // The message is sent whatever happens here: a refusal only leaves the reply link out (never a second send).
    const linked = await host.post({ type: "messageMeta", id: cmd.botId, messageId: stored, meta: { key: "replyTo", version: 0, value: replyTo } });
    if (!linked.ok) host.sync.emit({ type: "message.updated", botId: cmd.botId, message: {
      id: viewId, role: "user", text: cmd.text, time: track.timeOf(viewId, host.sync.now),
      ...(files.length ? { attachments: files.map((file) => pendingAttachment(cmd.botId, file)) } : {}),
    } });
  }
  void host.refresh(cmd.botId);
  return ok({ messageId: viewId, turnId: null } satisfies ResultOf<"chat.send">);
}

const pendingView = (file: PendingFile): PendingFileView => ({ id: file.id, name: file.name, kind: file.kind });
const pendingAttachment = (botId: string, file: PendingFile): AttachmentView =>
  ({ name: file.name, kind: file.kind, url: attachmentURL(botId, `pending:${file.id}`) });

function read(botId: string, host: CommandHost): Answer {
  const track = trackOr(botId, host);
  if (isAnswer(track)) return track;
  if (track.unread !== 0) {
    track.unread = 0;
    host.tellRow(botId);
  }
  return ok({ read: true } satisfies ResultOf<"chat.read">);
}

async function stop(cmd: Of<"turn.stop">, host: CommandHost): Promise<Answer> {
  const track = trackOr(cmd.botId, host);
  if (isAnswer(track)) return track;
  const messageId = turnMessageOf(cmd.turnId);
  if (messageId === null) return fail("not_found", "That turn is not one of Core v5's.");
  const result = await host.post({ type: "cancel", id: cmd.botId, messageId });
  if (!result.ok && result.status !== 404) return statusError(result.status, "turn.stop");
  void host.refresh(cmd.botId);
  return ok({ stopped: result.ok, killed: [], forced: false } satisfies ResultOf<"turn.stop">);
}

const AWAITED: Record<string, "done" | "stopped" | "failed"> = { completed: "done", interrupted: "stopped", failed: "failed" };

async function awaitTurn(cmd: Of<"turn.await">, host: CommandHost): Promise<Answer> {
  const messageId = turnMessageOf(cmd.turnId);
  if (messageId === null || !host.track(cmd.botId)) return fail("not_found", "That turn is not one of Core v5's.");
  const status = await host.awaitTurn(cmd.botId, messageId);
  if (status === undefined) return fail("not_found", "Core v5 does not know that turn.");
  const state = Object.hasOwn(AWAITED, status) ? AWAITED[status]! : "streaming";
  return ok({ status: state } satisfies ResultOf<"turn.await">);
}

async function decide(
  botId: string, messageId: string, host: CommandHost,
  build: (approval: { kind: "reply" | "approve"; version: number }) => { input: PilotInput; outcome: { index: number } | { text: string } } | Answer,
): Promise<Answer> {
  const track = trackOr(botId, host);
  if (isAnswer(track)) return track;
  const approvalId = approvalIdOf(messageId);
  if (approvalId === null) return fail("bad_request", "That line is not a Core v5 approval.");
  const approval = track.approvals.get(approvalId);
  if (!approval) return ok({ accepted: false });
  const built = build(approval);
  if (isAnswer(built)) return built;
  const key = `${botId}\u0000${approvalId}`;
  if (host.answering.has(key)) return ok({ accepted: false });
  host.answering.add(key);
  // Kept before the decision goes out: a change notice can bring the closed card back before the answer to this POST,
  // and the card must then show this choice, not "Answered elsewhere".
  const outcome = built.outcome;
  track.answered.set(approvalId, outcome);
  try {
    const result = await host.post(built.input);
    if (!result.ok) {
      const refused = result.status === 409 || result.status === 404;
      if (track.answered.get(approvalId) === outcome) track.answered.delete(approvalId);
      else if (refused && !track.approvals.has(approvalId)) {
        // A change notice closed the card with this window's choice before Core v5 refused it: someone else answered.
        const id = approvalViewId(approvalId);
        if (id) host.sync.emit({ type: "message.updated", botId, message: approvalView(approval, id, track.timeOf(id, host.sync.now), { elsewhere: true }) });
      }
      // A stale version (someone answered first) or a second decision: Core v5 refuses it (409), so it happens at most once.
      return refused ? ok({ accepted: false }) : statusError(result.status, "Not answered");
    }
    await host.refresh(botId);
    return ok({ accepted: true });
  } catch (error) {
    if (track.answered.get(approvalId) === outcome) track.answered.delete(approvalId);
    throw error;
  } finally {
    host.answering.delete(key);
  }
}

function choose(cmd: Of<"chat.choose">, host: CommandHost): Promise<Answer> {
  if (approvalIdOf(cmd.messageId) === null) return answerQuestion(cmd.botId, cmd.messageId, { index: cmd.index }, host);
  return decide(cmd.botId, cmd.messageId, host, (approval) => {
    if (approval.kind !== "approve") return fail("bad_request", "That card takes words, not a button.");
    if (cmd.index !== ALLOW_INDEX && cmd.index !== DENY_INDEX) return fail("bad_request", "That card has two buttons.");
    const decision = cmd.index === ALLOW_INDEX ? "allow" as const : "deny" as const;
    return {
      input: { type: "decide", id: approvalIdOf(cmd.messageId)!, decision: { kind: "approve", version: approval.version, decision } },
      outcome: { index: cmd.index },
    };
  });
}

async function answer(cmd: Of<"chat.answer">, host: CommandHost): Promise<Answer> {
  if (approvalIdOf(cmd.messageId) === null) {
    if (cmd.images?.length || cmd.picks?.length) return fail("bad_request", "Core v5 questions take a button or words.");
    return answerQuestion(cmd.botId, cmd.messageId, { text: cmd.text }, host);
  }
  return decide(cmd.botId, cmd.messageId, host, (approval) => {
    if (approval.kind !== "reply") return fail("bad_request", "That card takes a button, not words.");
    if (cmd.images?.length) return fail("bad_request", "Pictures in an answer are not wired to Core v5 yet (Phase 2).");
    const text = cmd.text.trim();
    if (!text || cmd.text.length > CORE_TEXT_LIMIT || SQLITE_UNSAFE.test(cmd.text)) return fail("bad_request", "Core v5 cannot take that answer.");
    return {
      input: { type: "decide", id: approvalIdOf(cmd.messageId)!, decision: { kind: "reply", version: approval.version, text: cmd.text } },
      outcome: { text: cmd.text },
    };
  });
}

async function models(engine: HeadEngine, host: CommandHost): Promise<ModelDiscovery> {
  const result = await host.post({ type: "engineModels", engine });
  const parsed = result.ok ? pilotEngineModels.safeParse(result.value) : null;
  if (!parsed?.success) {
    return { status: "unavailable", models: [], source: "core-v5", message: result.ok ? "Core v5 sent a model list this window cannot read." : `Core v5 answered ${result.status}.` };
  }
  const list: DiscoveredModel[] = parsed.data.map((row) => ({ id: row.id, name: row.name, isDefault: false, efforts: row.efforts.length ? row.efforts : null }));
  return { status: "ready", models: list, source: "core-v5", message: "" };
}

function choicesView(botId: string, host: CommandHost): BotSettingsView {
  const choices = host.store.choicesOf(botId);
  const primary = host.store.primaryOf(botId);
  const effort = choices.effort ?? null;
  return {
    botId,
    engines: [primary.engine],
    primary: choices.primary ?? null,
    primaryEffective: primary.engine,
    model: choices.model ?? null,
    effort,
    efforts: {
      claude: choices.efforts?.claude ?? effort, codex: choices.efforts?.codex ?? effort, agy: choices.efforts?.agy ?? effort,
    },
    // Workers' defaults are Phase 2 (2.1): shown as "the default" until then.
    subagentModel: null,
    codexModel: choices.codexModel ?? null,
    agyModel: choices.agyModel ?? null,
  };
}

function botSettings(botId: string, host: CommandHost): Answer {
  const track = trackOr(botId, host);
  if (isAnswer(track)) return track;
  return ok(choicesView(botId, host));
}

function configure(cmd: Of<"bot.configure">, host: CommandHost): Answer {
  const track = trackOr(cmd.botId, host);
  if (isAnswer(track)) return track;
  const unsupported = (["codexWorkerFast", "subagentModel", "subagentEffort", "agyWorkerModel", "agyWorkerEffort", "codexWorkers"] as const)
    .filter((key) => cmd[key] !== undefined);
  if (unsupported.length) return fail("forbidden", `Worker choices (${unsupported.join(", ")}) are not wired to Core v5 yet (Phase 2).`);
  const current = host.store.choicesOf(cmd.botId);
  const next: BotChoices = { ...current };
  if (cmd.primary !== undefined) next.primary = cmd.primary;
  if (cmd.model !== undefined) next.model = cmd.model;
  if (cmd.codexModel !== undefined) next.codexModel = cmd.codexModel;
  if (cmd.agyModel !== undefined) next.agyModel = cmd.agyModel;
  if (cmd.effort !== undefined) next.effort = cmd.effort;
  if (cmd.efforts) next.efforts = { ...current.efforts, ...cmd.efforts };
  for (const key of ["model", "codexModel", "agyModel"] as const) {
    const value = next[key];
    if (value && !pilotModelId.safeParse(value).success) return fail("bad_request", `Core v5 cannot use the model ${JSON.stringify(value)}.`);
  }
  host.store.setChoices(cmd.botId, next);
  track.heads = [host.store.primaryOf(cmd.botId).engine];
  host.tellRow(cmd.botId);
  return ok(choicesView(cmd.botId, host));
}

const BYPASS_KEYS: ReadonlySet<string> = new Set(["claudeBypassPermissions", "codexBypassPermissions", "agyBypassPermissions"]);

type Mode = NonNullable<PilotProject["permissionMode"]>;
interface ProjectMode { id: string; name: string; before: Mode }

/** One change at a time: two quick taps on a permission switch never interleave their project changes. */
function setSetting(change: SettingsChange, host: CommandHost): Promise<Answer> {
  return host.serial(() => changeSetting(change, host));
}

/**
 * v3's permission switches are global (each engine skips its asks, or not); Core v5 keeps one mode per project. Any
 * switch on means "full" for every project bot; all off means "ask". Every project's mode is read first, then each is
 * changed; when one change or the saving of the setting fails, the
 * projects already changed are put back, so the switch never shows a mode Core v5 does not have.
 */
async function changeSetting(change: SettingsChange, host: CommandHost): Promise<Answer> {
  const patched: ProjectMode[] = [];
  if (BYPASS_KEYS.has(change.key)) {
    const next = host.store.preview(change);
    const mode: Mode = next.claudeBypassPermissions || next.codexBypassPermissions || next.agyBypassPermissions ? "full" : "ask";
    const projects = await projectModes(host);
    if (isAnswer(projects)) return projects;
    for (const project of projects) {
      if (project.before === mode) continue;
      // Listed before the change goes out: a failed answer (a 502, a dropped socket) may still have changed it, so it is put back too.
      patched.push(project);
      const result = await host.post({ type: "projectSettings", id: project.id, permissionMode: mode });
      if (!result.ok) {
        const left = await putBack(patched, host);
        return fail("core_unavailable", `The permission mode was not changed on Core v5 for ${project.name} (${result.status}); the setting stays as it was.${left}`);
      }
    }
  }
  let settings: SettingsView;
  try {
    settings = host.store.set(change);
  } catch (error) {
    const left = await putBack(patched, host);
    return fail("internal", `The setting could not be saved (${errorText(error)}); it stays as it was.${left}`);
  }
  for (const { id } of patched) void host.refresh(id);
  host.sync.emit({ type: "settings.updated", settings });
  return ok(settings);
}

/**
 * Each project bot's permission mode now, read from Core v5 (a track's copy can be a refresh behind, and a project past
 * the start-up reads has none): nothing is changed when one cannot be read.
 */
async function projectModes(host: CommandHost): Promise<ProjectMode[] | Answer> {
  const projects: ProjectMode[] = [];
  for (const track of [...host.tracks()]) {
    if (track.project.role !== "project" && track.project.role !== undefined) continue;
    const result = await host.post({ type: "snapshot", id: track.botId });
    const mode = result.ok ? (result.value as PilotSnapshot).project.permissionMode : undefined;
    if (mode === undefined) {
      const why = result.ok ? "" : ` (${result.status})`;
      return fail("core_unavailable", `Core v5 did not give ${track.project.name}'s permission mode${why}; nothing was changed.`);
    }
    projects.push({ id: track.botId, name: track.project.name, before: mode });
  }
  return projects;
}

/** Puts changed projects back to their modes; says which could not be put back. */
async function putBack(patched: ProjectMode[], host: CommandHost): Promise<string> {
  const stuck: string[] = [];
  for (const { id, name, before } of patched) {
    const undo = await host.post({ type: "projectSettings", id, permissionMode: before });
    if (!undo.ok) stuck.push(name);
    void host.refresh(id);
  }
  return stuck.length ? ` These kept the new mode: ${stuck.join(", ")}.` : "";
}

const MARKDOWN_LINK = /\[[^\]\n]+\]\(([^)\s]+)\)/g;

/**
 * v3 core's rule (core/server/commands.ts "link.authorize"), for what Core v5 has: a link counts only when a Markdown
 * link `[..](url)` in a bot line names it (or the same file); `result` when a bot line does; `linked` for the user's own
 * click (bot lines and notices) or a bot line. `messageId` must name one of this chat's bot lines. Pins and card
 * pictures do not exist on Core v5 yet, so a request naming one is refused.
 */
function authorize(cmd: Of<"link.authorize">, host: CommandHost): Answer {
  const no = ok({ result: false, linked: false } satisfies ResultOf<"link.authorize">);
  const chat = host.sync.chat(cmd.botId);
  if (!chat || cmd.pinId !== undefined || cmd.cardImage !== undefined) return no;
  if (cmd.messageId !== undefined && !chat.messages.some((line) => line.id === cmd.messageId && line.role === "bot")) return no;
  const target = filePath(cmd.url);
  const same = (url: string) => url === cmd.url || (target !== null && filePath(url) === target);
  let result = false;
  let linked = false;
  for (const line of chat.messages) {
    if (line.role !== "bot" && !(cmd.source === "user" && line.role === "notice")) continue;
    if (![...line.text.matchAll(MARKDOWN_LINK)].some((match) => same(match[1]!))) continue;
    if (line.role === "bot") { result = true; linked = true; }
    else linked = true;
  }
  return ok({ result, linked } satisfies ResultOf<"link.authorize">);
}

// -------------------------------------------------------------------------------------------
// Message metadata: a question's buttons (`choices`), reactions and replies

/** Writes one metadata key by compare-and-set; a conflict reads the snapshot again and tries once more with what it holds. */
async function writeMeta(
  botId: string, v5Id: number, host: CommandHost,
  next: (meta: PilotMessageMeta | undefined) => PilotMetaWrite | Answer | null,
): Promise<Answer | { version: number } | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // Read again on each attempt: after a conflict the refreshed snapshot holds the version that won.
    const track = host.track(botId);
    if (!track) return fail("not_found", `No bot ${JSON.stringify(botId)} on Core v5.`);
    const write = next(track.meta.get(v5Id));
    if (write === null || isAnswer(write)) return write;
    const result = await host.post({ type: "messageMeta", id: botId, messageId: v5Id, meta: write });
    if (result.ok) return result.value as { version: number };
    if (result.status !== 409 || attempt === 1) return statusError(result.status, "Not changed");
    await host.refresh(botId);
  }
  return null;
}

async function react(cmd: Of<"chat.react">, host: CommandHost): Promise<Answer> {
  const track = trackOr(cmd.botId, host);
  if (isAnswer(track)) return track;
  const v5Id = v5IdOf(track, cmd.messageId);
  if (v5Id === null) return fail("bad_request", "That line is not stored on Core v5 yet.");
  const written = await writeMeta(cmd.botId, v5Id, host, (meta) => {
    const stored = meta?.reactions;
    const list = stored?.value ?? [];
    const mine = list.some((reaction) => reaction.emoji === cmd.emoji && reaction.actor === "user");
    if (mine === cmd.present) return null;
    const value = cmd.present ? [...list, { emoji: cmd.emoji, actor: "user" }]
      : list.filter((reaction) => !(reaction.emoji === cmd.emoji && reaction.actor === "user"));
    if (value.length > 60) return fail("bad_request", "That line has as many reactions as Core v5 keeps.");
    return { key: "reactions", version: stored?.version ?? 0, value };
  });
  if (written === null) return ok({ changed: false } satisfies ResultOf<"chat.react">);
  if (isAnswer(written)) return written;
  await host.refresh(cmd.botId);
  return ok({ changed: true } satisfies ResultOf<"chat.react">);
}

/**
 * A button or words on a line with `choices` metadata: the pick is kept on the line (compare-and-set, so one answer
 * wins), then sent as the user's message. The send's request id is the line's and the pick's, so a retry sends once.
 */
async function answerQuestion(botId: string, messageId: string, pick: { index: number } | { text: string }, host: CommandHost): Promise<Answer> {
  const track = trackOr(botId, host);
  if (isAnswer(track)) return track;
  const v5Id = v5IdOf(track, messageId);
  const choices = v5Id === null ? undefined : track.meta.get(v5Id)?.choices;
  if (v5Id === null || !choices?.value) return fail("not_found", "That line has no question to answer.");
  const key = `${botId}\u0000q${v5Id}`;
  if (host.answering.has(key)) return ok({ accepted: false });
  host.answering.add(key);
  try {
    let words = "";
    const written = await writeMeta(botId, v5Id, host, (meta) => {
      const stored = meta?.choices;
      const value = stored?.value;
      if (!stored || !value || value.chosen != null || value.answer != null) return null;
      if ("index" in pick) {
        const option = value.options[pick.index];
        if (!option) return fail("bad_request", "That question has no such button.");
        words = option.label;
        return { key: "choices", version: stored.version, value: { ...value, chosen: pick.index } };
      }
      const text = pick.text.trim();
      if (!text || pick.text.length > 4_000 || SQLITE_UNSAFE.test(pick.text)) return fail("bad_request", "Core v5 cannot take that answer.");
      words = pick.text;
      return { key: "choices", version: stored.version, value: { ...value, answer: pick.text } };
    });
    if (written === null) return ok({ accepted: false });
    if (isAnswer(written)) return written;
    const requestId = "index" in pick ? `v5q-${v5Id}-${pick.index}` : `v5q-${v5Id}-a${written.version}`;
    const sent = await host.post({ type: "send", id: botId, requestId, text: words.slice(0, CORE_TEXT_LIMIT) });
    await host.refresh(botId);
    return sent.ok ? ok({ accepted: true }) : statusError(sent.status, "The answer was kept on the line but not sent");
  } finally {
    host.answering.delete(key);
  }
}

// -------------------------------------------------------------------------------------------
// Files: the input box's (uploaded at once, sent by id with the next message) and a line's (read on demand)

async function addFile(botId: string, name: string, bytes: Buffer, host: CommandHost): Promise<Answer> {
  const track = trackOr(botId, host);
  if (isAnswer(track)) return track;
  const fileName = cleanFileName(name);
  const fits = (target: BotTrack) => {
    if (target.files.length >= FILES_PER_MESSAGE) return fail("bad_request", `Core v5 takes at most ${FILES_PER_MESSAGE} files with one message.`);
    const total = target.files.reduce((sum, file) => sum + file.size, 0) + bytes.length;
    return total > FILE_BYTES_LIMIT ? fail("bad_request", "Core v5 takes at most 16 MB of files with one message.") : null;
  };
  if (!bytes.length) return fail("bad_request", `${fileName} is empty.`);
  const over = fits(track);
  if (over) return over;
  const type = uploadType(fileName, bytes);
  if (!type) return fail("bad_request", `Core v5 takes pictures (PNG, JPEG, GIF, WebP), PDF and UTF-8 text; ${fileName} is none of these.`);
  const result = await host.upload(botId, { name: fileName, mimeType: type, bytes });
  if (!result.ok) {
    if (result.status === 413) return fail("bad_request", `${fileName} is larger than Core v5 takes (16 MB).`);
    if (result.status === 415) return fail("bad_request", `Core v5 did not take ${fileName}: its contents are not what its name says.`);
    return statusError(result.status, `${fileName} was not added`);
  }
  // The bot may have gone, or the box filled up, while the file went up (CS-02): checked again before it is listed.
  if (host.track(botId) !== track) return fail("not_found", `No bot ${JSON.stringify(botId)} on Core v5.`);
  const late = fits(track);
  if (late) return late;
  const uploaded = result.value as PilotUpload;
  const file: PendingFile = { id: `f-${host.newId()}`, name: fileName, kind: fileKind(fileName, type), attachmentId: uploaded.id, size: bytes.length };
  const path = host.keepFile(bytes, type);
  if (path) track.keep(`pending:${file.id}`, { path, type });
  track.files.push(file);
  const files = track.files.map(pendingView);
  host.sync.emit({ type: "files.updated", botId, files });
  return ok({ files });
}

async function addData(cmd: Of<"files.data">, host: CommandHost): Promise<Answer> {
  const bytes = Buffer.from(cmd.base64, "base64");
  if (bytes.length > FILE_BYTES_LIMIT) return fail("bad_request", `${cleanFileName(cmd.name)} is larger than Core v5 takes (16 MB).`);
  return addFile(cmd.botId, cmd.name, bytes, host);
}

async function addPaths(cmd: Of<"files.add">, host: CommandHost): Promise<Answer> {
  let last: Answer | null = null;
  const problems: string[] = [];
  for (const path of cmd.paths) {
    let file: { name: string; bytes: Buffer };
    try { file = host.readFile(path, FILE_BYTES_LIMIT); } catch (error) { problems.push(errorText(error)); continue; }
    const added = await addFile(cmd.botId, file.name, file.bytes, host);
    if (added.ok) last = added;
    else problems.push(added.error.message);
  }
  // Some taken, some not: the box shows the ones taken (the composer lists them); none taken: why not.
  if (last) return last;
  return problems.length ? fail("bad_request", problems.join(" ").slice(0, 2_000)) : ok({ files: host.track(cmd.botId)?.files.map(pendingView) ?? [] });
}

function removeFile(cmd: Of<"files.remove">, host: CommandHost): Answer {
  const track = trackOr(cmd.botId, host);
  if (isAnswer(track)) return track;
  const at = track.files.findIndex((file) => file.id === cmd.id);
  if (at >= 0) {
    track.files.splice(at, 1);
    host.sync.emit({ type: "files.updated", botId: cmd.botId, files: track.files.map(pendingView) });
  }
  return ok({ files: track.files.map(pendingView) });
}

/** The chat origin's file: one waiting in this bot's input box, or a file of one of this chat's lines; never any other. */
async function attachmentFile(cmd: Of<"attachment.file">, host: CommandHost): Promise<Answer> {
  const track = trackOr(cmd.botId, host);
  if (isAnswer(track)) return track;
  const kept = track.kept.get(cmd.ref);
  if (kept) return ok(kept satisfies ResultOf<"attachment.file">);
  const ref = fileRefOf(cmd.ref);
  const file = ref ? track.attachments.get(ref.messageId)?.find((row) => row.id === ref.position) : undefined;
  if (!ref || !file) return fail("not_found", "That file is not one of this chat's.");
  const result = await host.download(cmd.botId, ref.messageId, ref.position);
  if (!result.ok) return statusError(result.status, "The file was not read");
  if (host.track(cmd.botId) !== track) return fail("not_found", `No bot ${JSON.stringify(cmd.botId)} on Core v5.`); // Gone meanwhile (CS-02).
  const type = file.mimeType ?? typeByName(file.name) ?? "application/octet-stream";
  const path = host.keepFile(result.bytes, type);
  if (!path) return fail("internal", "The window has no folder to keep files in.");
  track.keep(cmd.ref, { path, type });
  return ok({ path, type } satisfies ResultOf<"attachment.file">);
}

// -------------------------------------------------------------------------------------------
// Workers

function workerOr(cmd: { botId: string; subagentId: string }, host: CommandHost) {
  const track = trackOr(cmd.botId, host);
  if (isAnswer(track)) return track;
  const worker = track.workers.get(cmd.subagentId);
  return worker ? { track, worker } : fail("not_found", "Core v5 has no such worker for this bot.");
}

async function stopWorker(cmd: Of<"agent.stop">, host: CommandHost): Promise<Answer> {
  const found = workerOr(cmd, host);
  if (isAnswer(found)) return found;
  const { track, worker } = found;
  if (worker.status !== "running") return ok({ agentId: worker.id, stopped: false } satisfies ResultOf<"agent.stop">);
  const key = `${cmd.botId}\u0000w${worker.id}`;
  if (host.answering.has(key)) return ok({ agentId: worker.id, stopped: false } satisfies ResultOf<"agent.stop">);
  host.answering.add(key);
  try {
    const result = await host.post({ type: "workerCancel", id: cmd.botId, workerId: worker.id });
    if (!result.ok && result.status !== 404) return statusError(result.status, "agent.stop");
    if (result.ok) track.stopped.add(worker.id);
    await host.refresh(cmd.botId);
    return ok({ agentId: worker.id, stopped: result.ok } satisfies ResultOf<"agent.stop">);
  } finally {
    host.answering.delete(key);
  }
}

function viewWorker(cmd: Of<"subagent.view">, host: CommandHost): Answer {
  const found = workerOr(cmd, host);
  return isAnswer(found) ? found : ok({ subagent: workerView(found.worker, cmd.botId) } satisfies ResultOf<"subagent.view">);
}

function settleWorker(cmd: Of<"subagent.settle">, host: CommandHost): Answer {
  const found = workerOr(cmd, host);
  if (isAnswer(found)) return found;
  const changed = found.worker.settled !== cmd.settled;
  found.worker.settled = cmd.settled;
  if (changed) host.tellRow(cmd.botId);
  return ok({ changed } satisfies ResultOf<"subagent.settle">);
}

function workerCwd(cmd: Of<"worker.cwd">, host: CommandHost): Answer {
  const found = workerOr(cmd, host);
  return isAnswer(found) ? found : ok({ cwd: found.track.project.cwd ?? null } satisfies ResultOf<"worker.cwd">);
}

// -------------------------------------------------------------------------------------------
// Routines (GET/POST /api/bots/:id/routines, /control, /:routine/history)

/** The bot's routines as v3 lists them; a watch's last run comes from its history. */
export async function readRoutines(botId: string, host: Pick<CommandHost, "post" | "sync">): Promise<ResultOf<"routines.list">> {
  const result = await host.post({ type: "routineList", id: botId });
  if (!result.ok) return { routines: [], error: `Core v5 did not list the routines (${result.status}).` };
  const rows = (result.value as PilotRoutineRows).routines;
  const runs = new Map<string, WatchRun | null>();
  await Promise.all(rows.filter((row) => row.kind === "watch").map(async (row) => {
    const history = await host.post({ type: "routineHistory", id: botId, routineId: row.id });
    const last = history.ok ? (history.value as PilotRoutineRuns).runs[0] : undefined;
    runs.set(row.id, last ? { at: last.dueAt, passed: last.outcome === "passed" ? true : last.outcome === "failed" ? false : null } : null);
  }));
  const now = host.sync.nowMs();
  const routines: RoutineView[] = rows.map((row) => routineView(row, now, runs.get(row.id)));
  return { routines, error: null };
}

async function listRoutines(botId: string, host: CommandHost): Promise<Answer> {
  const track = trackOr(botId, host);
  if (isAnswer(track)) return track;
  const view = await readRoutines(botId, host);
  if (view.error === null) host.watchRoutines(botId, view);
  return ok(view);
}

function scheduleOf(cmd: Of<"routines.change">, host: CommandHost): PilotRoutineSchedule | Answer {
  const task = cmd.task?.trim();
  if (!task || SQLITE_UNSAFE.test(task)) return fail("bad_request", "A routine needs a task.");
  const base = { requestId: cmd.requestId && pilotId.safeParse(cmd.requestId).success ? cmd.requestId : `v5r-${host.newId()}`, task,
    ...(cmd.timezone ? { timezone: cmd.timezone } : {}) };
  const kind = cmd.kind ?? (cmd.at !== undefined ? "once" : "recurring");
  if (kind === "once") {
    const at = routineTime(cmd.at);
    return at ? { ...base, kind, at } : fail("bad_request", "A one-time routine needs its time.");
  }
  const cron = cmd.cron?.trim();
  if (!cron) return fail("bad_request", "A recurring routine needs its schedule.");
  if (kind === "recurring") return { ...base, kind, cron };
  const command = cmd.command?.trim();
  return command ? { ...base, kind, cron, command } : fail("bad_request", "A watch needs its command.");
}

async function changeRoutine(cmd: Of<"routines.change">, host: CommandHost): Promise<Answer> {
  const track = trackOr(cmd.botId, host);
  if (isAnswer(track)) return track;
  let input: PilotInput;
  if (cmd.operation === "create") {
    const schedule = scheduleOf(cmd, host);
    if (isAnswer(schedule)) return schedule;
    input = { type: "routineCreate", id: cmd.botId, schedule };
  } else {
    if (!cmd.id || !pilotId.safeParse(cmd.id).success) return fail("not_found", "Core v5 has no such routine.");
    input = { type: "routineControl", id: cmd.botId, routineId: cmd.id, operation: cmd.operation };
  }
  const result = await host.post(input);
  if (!result.ok) {
    if (result.status === 409) return fail("conflict", "Core v5 refused the change: a time already past, too many routines, or one that has already ended.");
    if (result.status === 403) return fail("forbidden", "Core v5 does not run watch commands for this bot.");
    return statusError(result.status, "The routine was not changed");
  }
  const view = await readRoutines(cmd.botId, host);
  if (view.error === null) host.watchRoutines(cmd.botId, view);
  host.sync.emit({ type: "routines.updated", botId: cmd.botId, ...view });
  return ok(view satisfies ResultOf<"routines.change">);
}
