// The v3 contract's project and local settings commands → Core v5 (plan §4.1, §4.4, Phase 2): `bots.create` and
// `projects.add` (`POST /api/bots`, then `PATCH /api/bots/:id {cwd}`), renaming a project (`PATCH {name}`), the workers'
// part of `bot.configure` (`PATCH` worker defaults), `engineDefaults.applyAll` (each bot's local choices), and the
// machine-local `skills.view` / `doctor.view` / `doctor.run` (v3's own `SkillsService` / `DoctorModel`). Everything goes
// through `SettingsBridgeHost` (plan S4); `commands.ts` calls `answerSettingsCommand` for the commands it lists.
// Already in `commands.ts` / `client.ts` and not repeated here: `settings.get/set`, `bot.settings`, the engine choices of
// `bot.configure`, `chat.read`, `chat.shown`.
import { randomUUID } from "node:crypto";
import { basename, isAbsolute, resolve } from "node:path";
import type { BotSettingsView, Command, CommandType, ResultOf, WireError } from "../../contract";
import { pilotId, pilotModelId, pilotProjectCwd, type PilotInput, type PilotProject, type PilotResult, type PilotWorkerDefaultsPatch } from "../../contract/pilot";
import type { DoctorModel } from "../../core/doctor";
import { botName } from "../../core/projects";
import type { SkillsService } from "../../core/skills-service";
import { errorText } from "../../core/error-text";
import { canonicalPath } from "./core-client-like";
import type { BotChoices, LocalStore } from "./local-store";

export type SettingsAnswer = { ok: true; result: unknown } | { ok: false; error: WireError };

/** One project bot as Core v5 last listed it. */
export interface SettingsProject { project: PilotProject; working: boolean }

/** What the settings commands need of the client (at most 8 members, plan S4). */
export interface SettingsBridgeHost {
  post(input: PilotInput): Promise<PilotResult>;
  readonly store: Readonly<Pick<LocalStore, "settings" | "choicesOf" | "setChoices">>;
  /** Core v5's bots as last read (main, maintainer and projects). */
  projects(): readonly SettingsProject[];
  /** Read the bot list again (a new or renamed project then shows, with its `bot.updated`). */
  refresh(): Promise<void>;
  /** A bot's row changed here (its heads): tell it. */
  tellRow(botId: string): void;
  /** A new bot's job, kept by the window until Core v5 has a place for it (C5): never dropped on the floor. */
  keepJob(botId: string, job: string): void;
  readonly doctor: Readonly<Pick<DoctorModel, "view" | "run">>;
  readonly skills: Readonly<Pick<SkillsService, "readView">>;
}

/** The commands `answerSettingsCommand` answers. */
export const SETTINGS_COMMANDS = [
  "bots.create", "projects.add", "engineDefaults.applyAll", "skills.view", "doctor.view", "doctor.run",
] as const satisfies readonly CommandType[];
export type SettingsCommandType = typeof SETTINGS_COMMANDS[number];
const HANDLED: ReadonlySet<string> = new Set(SETTINGS_COMMANDS);

export const isSettingsCommand = (cmd: Command): cmd is Extract<Command, { type: SettingsCommandType }> => HANDLED.has(cmd.type);

/** Names a new bot may not take: they would pass for someone else in a group chat or an @ (v3 core/server/bots.ts). */
const RESERVED_NAMES = ["Main bot", "Maintainer", "User", "App", "Notice"];

const ok = (result: unknown): SettingsAnswer => ({ ok: true, result });
const fail = (code: WireError["code"], message: string): SettingsAnswer => ({ ok: false, error: { code, message: message.slice(0, 2_000) } });

function statusError(status: number, what: string): SettingsAnswer {
  const code = status === 400 || status === 413 || status === 422 ? "bad_request" : status === 403 ? "forbidden" : status === 404 ? "not_found"
    : status === 409 ? "conflict" : status === 503 ? "core_unavailable" : "internal";
  return fail(code, `${what}: Core v5 answered ${status}.`);
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Creations in flight, per host and per key (a bot's name, a project's real folder): a double tap or a retry while the
 * first is still on its way gets the first one's answer, so one project is made, not two (CS-11, checklist 8).
 */
const inFlight = new WeakMap<SettingsBridgeHost, Map<string, Promise<SettingsAnswer>>>();

function once(host: SettingsBridgeHost, key: string, work: () => Promise<SettingsAnswer>): Promise<SettingsAnswer> {
  let running = inFlight.get(host);
  if (!running) inFlight.set(host, running = new Map());
  const earlier = running.get(key);
  if (earlier) return earlier;
  const table = running;
  const promise = work().finally(() => { if (table.get(key) === promise) table.delete(key); });
  table.set(key, promise);
  return promise;
}

/** The commands of `SETTINGS_COMMANDS`; null for any other (the caller answers it). */
export function answerSettingsCommand(cmd: Command, host: SettingsBridgeHost): Promise<SettingsAnswer> | null {
  if (!isSettingsCommand(cmd)) return null;
  switch (cmd.type) {
    case "bots.create": return createBot(cmd.name, cmd.job, host);
    case "projects.add": return addProject(cmd.folder, host);
    case "engineDefaults.applyAll": return Promise.resolve(applyEngineDefaults(host, cmd.confirmed));
    case "skills.view": return host.skills.readView().then(ok, (error: unknown) => fail("internal", `Skills could not be read: ${errorText(error)}`));
    case "doctor.view": return Promise.resolve(ok(host.doctor.view()));
    case "doctor.run": return host.doctor.run(cmd.includeLatest).then(ok, (error: unknown) => fail("internal", `The check did not run: ${errorText(error)}`));
  }
}

/** A fresh Core v5 project id (an upper-case UUID, as v3 makes a bot's); refused when it would not be a Core v5 id. */
function newProjectId(make: () => string): string | null {
  const id = make();
  return pilotId.safeParse(id).success ? id : null;
}

/**
 * `bots.create`: a bot of its own is a Core v5 project with no folder. A project bot of the same name (any letter case)
 * is that one (`created: false`, as v3); a reserved name or a manager's is refused. The job stays with the window
 * (`keepJob`) until Core v5 keeps it (C5).
 */
export function createBot(rawName: string, rawJob: string, host: SettingsBridgeHost, make: () => string = () => randomUUID().toUpperCase()): Promise<SettingsAnswer> {
  const name = botName(rawName);
  const job = rawJob.trim();
  if (!name || !job) return Promise.resolve(fail("bad_request", "A bot needs a name and a job."));
  return once(host, `bot\u0000${name.toLowerCase()}`, () => makeBot(name, job, host, make));
}

async function makeBot(name: string, job: string, host: SettingsBridgeHost, make: () => string): Promise<SettingsAnswer> {
  const projects = host.projects().filter(({ project }) => !project.parentId);
  const existing = projects.find(({ project }) => (project.role ?? "project") === "project" && !project.cwd && same(project.name, name));
  if (existing) return ok({ botId: existing.project.id, created: false } satisfies ResultOf<"bots.create">);
  const others = [...RESERVED_NAMES, ...projects.filter(({ project }) => project.role !== "project" || !!project.cwd).map(({ project }) => project.name)];
  if (others.some((other) => same(other, name))) {
    return fail("conflict", `No bot was made: the name ${JSON.stringify(name)} is already used by a project or the app.`);
  }
  const id = newProjectId(make);
  if (id === null) return fail("internal", "No bot was made: the new id would not be a Core v5 id.");
  const result = await host.post({ type: "create", id, name });
  if (!result.ok) return statusError(result.status, "No bot was made");
  host.keepJob(id, job);
  await host.refresh();
  return ok({ botId: id, created: true } satisfies ResultOf<"bots.create">);
}

/** The folder's own name (after `..` and `.` are resolved), as one clean bot name; "Project" when that is empty (`/`). */
function folderName(folder: string): string {
  return botName(basename(resolve(folder))) || "Project";
}

/**
 * `projects.add` (main's folder picker): a folder becomes a Core v5 project. A project already on that folder (the same
 * real path, letter case folded where the disk ignores it) is that one. Core v5 checks the folder on disk and makes it
 * canonical; a folder it refuses after the project was made is said with the project's name (Core v5 has no delete yet, C6).
 */
export function addProject(folder: string, host: SettingsBridgeHost, make: () => string = () => randomUUID().toUpperCase()): Promise<SettingsAnswer> {
  // Checked before anything is made: a folder Core v5's own cwd rule would refuse must not leave a project behind (CS-12).
  if (!isAbsolute(folder) || !pilotProjectCwd.safeParse(folder).success) {
    return Promise.resolve(fail("bad_request", "A project folder must be an absolute path Core v5 can keep."));
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(folder)) return Promise.resolve(fail("bad_request", "That folder name has a control character."));
  const wanted = canonicalPath(folder);
  return once(host, `folder\u0000${wanted}`, () => placeProject(folder, wanted, host, make));
}

async function placeProject(folder: string, wanted: string, host: SettingsBridgeHost, make: () => string): Promise<SettingsAnswer> {
  const existing = host.projects().find(({ project }) => !project.parentId && project.cwd && canonicalPath(project.cwd) === wanted);
  if (existing) return ok({ botId: existing.project.id, added: false } satisfies ResultOf<"projects.add">);
  const id = newProjectId(make);
  if (id === null) return fail("internal", "No project was made: the new id would not be a Core v5 id.");
  const name = folderName(folder);
  const made = await host.post({ type: "create", id, name });
  if (!made.ok) return statusError(made.status, "No project was made");
  const placed = await host.post({ type: "projectSettings", id, cwd: folder });
  await host.refresh();
  if (!placed.ok) return statusError(placed.status, `The project ${JSON.stringify(name)} was made, but Core v5 did not take its folder`);
  return ok({ botId: id, added: true } satisfies ResultOf<"projects.add">);
}

/** Renames a project bot (`PATCH /api/bots/:id {name}`); Core v5 refuses main and Maintainer (404). */
export async function renameBot(botId: string, rawName: string, host: SettingsBridgeHost): Promise<SettingsAnswer> {
  const name = botName(rawName);
  if (!name) return fail("bad_request", "A bot needs a name.");
  const known = host.projects().find(({ project }) => project.id === botId);
  if (!known) return fail("not_found", `No bot ${JSON.stringify(botId)} on Core v5.`);
  if (RESERVED_NAMES.some((other) => same(other, name))
    || host.projects().some(({ project }) => project.id !== botId && same(project.name, name))) {
    return fail("conflict", `The name ${JSON.stringify(name)} is already used by another bot or the app.`);
  }
  const result = await host.post({ type: "projectSettings", id: botId, name });
  if (!result.ok) return statusError(result.status, "Not renamed");
  await host.refresh();
  return ok({ botId, name });
}

type Configure = Extract<Command, { type: "bot.configure" }>;
type WorkerEngine = "claude" | "codex" | "agy";

/** Whether `bot.configure` names any worker choice (`configureWorkers` answers those). */
export function hasWorkerChoices(cmd: Configure): boolean {
  return cmd.subagentModel !== undefined || cmd.subagentEffort !== undefined || cmd.agyWorkerModel !== undefined
    || cmd.agyWorkerEffort !== undefined || cmd.codexWorkers !== undefined || cmd.codexWorkerFast === true;
}

/**
 * The worker part of `bot.configure` as Core v5's one worker default (engine, model, effort). v3 keeps one per engine,
 * Core v5 one per project: a change naming two engines' workers, or Codex's Fast mode, is refused (nothing is sent).
 */
export function workerPatch(cmd: Configure): PilotWorkerDefaultsPatch | { refused: string } {
  if (cmd.codexWorkerFast === true || cmd.codexWorkers?.fast === true) {
    return { refused: "Codex workers' Fast mode has no place on Core v5." };
  }
  const named: { engine: WorkerEngine; model?: string | null; effort?: Configure["effort"] }[] = [];
  if (cmd.subagentModel !== undefined || cmd.subagentEffort !== undefined) {
    named.push({ engine: "claude", ...(cmd.subagentModel !== undefined ? { model: cmd.subagentModel } : {}), ...(cmd.subagentEffort !== undefined ? { effort: cmd.subagentEffort } : {}) });
  }
  if (cmd.agyWorkerModel !== undefined || cmd.agyWorkerEffort !== undefined) {
    named.push({ engine: "agy", ...(cmd.agyWorkerModel !== undefined ? { model: cmd.agyWorkerModel } : {}), ...(cmd.agyWorkerEffort !== undefined ? { effort: cmd.agyWorkerEffort } : {}) });
  }
  if (cmd.codexWorkers !== undefined) {
    named.push(cmd.codexWorkers === null ? { engine: "codex", model: null, effort: null } : { engine: "codex", model: cmd.codexWorkers.model, effort: cmd.codexWorkers.effort });
  }
  if (named.length === 0) return { refused: "No worker choice was given." };
  if (named.length > 1) return { refused: "Core v5 keeps one worker default per project: change one engine's workers at a time." };
  const [one] = named as [typeof named[number]];
  if (one.model !== undefined && one.model !== null && !pilotModelId.safeParse(one.model).success) return { refused: `Core v5 cannot use the model ${JSON.stringify(one.model)}.` };
  if (one.effort === "max" && one.engine !== "claude") return { refused: "Only Claude workers take the max effort." };
  return {
    defaultWorkerEngine: one.engine,
    ...(one.model !== undefined ? { defaultWorkerModel: one.model } : {}),
    ...(one.effort !== undefined ? { defaultWorkerEffort: one.effort } : {}),
  };
}

/** The worker fields of `BotSettingsView` from a Core v5 project's worker default (only its engine's are set). */
export function workerChoicesView(project: PilotProject): Pick<BotSettingsView, "subagentModel" | "subagentEffort" | "codexWorkers" | "agyWorkerModel" | "agyWorkerEffort"> {
  const engine = project.defaultWorkerEngine;
  const model = project.defaultWorkerModel ?? null;
  const effort = project.defaultWorkerEffort ?? null;
  return {
    subagentModel: engine === "claude" ? model : null,
    subagentEffort: engine === "claude" ? effort : null,
    codexWorkers: engine === "codex" && (model !== null || effort !== null) ? { model, effort, fast: null } : null,
    agyWorkerModel: engine === "agy" ? model : null,
    agyWorkerEffort: engine === "agy" ? effort : null,
  };
}

/**
 * `bot.configure`'s worker choices → `PATCH /api/bots/:id` (worker defaults). Answers the worker fields as Core v5 now
 * has them (read again after the change); `commands.ts` merges them into its `BotSettingsView`.
 */
export async function configureWorkers(cmd: Configure, host: SettingsBridgeHost): Promise<SettingsAnswer> {
  const known = host.projects().find(({ project }) => project.id === cmd.botId);
  if (!known) return fail("not_found", `No bot ${JSON.stringify(cmd.botId)} on Core v5.`);
  const patch = workerPatch(cmd);
  if ("refused" in patch) return fail("bad_request", patch.refused);
  const result = await host.post({ type: "workerDefaults", id: cmd.botId, patch });
  if (!result.ok) return statusError(result.status, "Workers' choice not changed");
  await host.refresh();
  const now = host.projects().find(({ project }) => project.id === cmd.botId)?.project ?? known.project;
  return ok(workerChoicesView(now));
}

/**
 * `engineDefaults.applyAll`: every bot's engine choices become the app's defaults (Settings → Engines and models). On
 * Core v5 these choices live in the window (they ride on each message until C5), so each bot's are written here; one
 * that cannot be written is listed and the rest go on, as v3 does. Refused unless `confirmed` is exactly `true`.
 */
export function applyEngineDefaults(host: SettingsBridgeHost, confirmed: unknown): SettingsAnswer {
  // The page asks first; without its `confirmed: true` nothing is written, whoever called (CS-12).
  if (confirmed !== true) return fail("bad_request", "Applying the engine defaults to every bot needs confirmed: true.");
  const defaults = host.store.settings().engineDefaults;
  const model = (value: string | null) => (value && pilotModelId.safeParse(value).success ? value : null);
  const failed: ResultOf<"engineDefaults.applyAll">["failed"] = [];
  let applied = 0;
  for (const { project } of host.projects()) {
    const before = host.store.choicesOf(project.id);
    const next: BotChoices = {
      ...before,
      primary: defaults.primary,
      model: model(defaults.models.claude), codexModel: model(defaults.models.codex), agyModel: model(defaults.models.agy),
      efforts: { ...defaults.efforts },
    };
    try {
      host.store.setChoices(project.id, next);
      applied += 1;
      host.tellRow(project.id);
    } catch (error) {
      failed.push({ botId: project.id, name: (botName(project.name) || project.id).slice(0, 200), reason: errorText(error).slice(0, 300) });
    }
  }
  return ok({ applied, failed } satisfies ResultOf<"engineDefaults.applyAll">);
}
