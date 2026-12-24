// Remote v1 (docs/remote-v1.md "One bot's settings"): what a paired device may read and change of one bot in its
// scope: each engine's model, thinking effort, worker model and worker effort, and the bot's pin and Idle. A fixed field
// list and narrow copies: no paths, routes, commands or permissions go out, and no frame of the device is ever passed on
// as `settings.set` or `bot.configure`; the command is built here from values this host offers for that bot now.
// Every change names what the page showed (`was`): another value on the computer is answered `changed`, nothing written.
// The device and its scope are checked again right before the write. botlingd takes both writes only as outbox slots, so
// one is given `PREFS_LIFE_MS` and then given up, and one left by a stopped agent is given up before it connects
// (daemon-port.ts): a change is never applied late. Its outcome is not journaled: the page reads the values again.
import type { BotSettingsView, BotView, Command } from "../contract";
import { EFFORTS_BY_ENGINE, modelIdEffort } from "../contract/efforts";
import { ModelId, type ModelDiscovery } from "../contract/model-discovery";
import { defaultWorkerModel, effectiveWorkerRoute } from "../contract/worker-default-model";
import type { CallResult, DaemonOutcome, DaemonPort } from "./gateway";
import type { PrefField, RemoteBotSettings, RemoteEngine, RemoteEngineSettings, RemoteError } from "./wire";

/** A change botlingd has not answered this soon is given up. */
export const PREFS_LIFE_MS = 5_000;
/** Models one engine's list carries at most (three engines' lists fit one frame). */
const MAX_MODELS = 80;
const NAME_CHARS = 100;
/** How long `bot.settings` waits for a list it does not hold; past it the answer says `loading` and the page reads again. */
export const MODEL_WAIT_MS = 300;
/** A held list this old is still answered at once, and read again behind the answer. */
export const MODEL_FRESH_MS = 10 * 60_000;
/** How long a failed read is answered again before the computer is asked anew (the page's re-reads must end). */
export const MODEL_FAILED_MS = 15_000;

/** The only commands this module ever hands to the port. */
export type PrefsCommand = Extract<Command, { type: "settings.set" } | { type: "bot.configure" } | { type: "heads.answerWith" }>;

/** What botlingd gives for one bot's settings and takes back (daemon-port.ts; a fake in unit tests). */
export interface PrefsPort {
  botSettings(botId: string): Promise<BotSettingsView>;
  engineModels(botId: string, engine: RemoteEngine): Promise<ModelDiscovery>;
  /** One change, only while botlingd is connected, never sent later than `PREFS_LIFE_MS`. `allowed` is asked right before. */
  write(command: PrefsCommand, allowed: () => boolean): Promise<Exclude<DaemonOutcome, { state: "pending" }>>;
}

export interface PrefsHost {
  daemon: PrefsPort & Pick<DaemonPort, "look" | "follow">;
  /** The bot, if the device sees it now. */
  bot(botId: string): Promise<BotView | null>;
  /** Whether the device is still paired and this bot still in its scope (no await: asked right before a write). */
  allowed(bot: BotView): boolean;
  beforeDispatch?: () => void | Promise<void>;
}

const no = (code: RemoteError["code"], message: string): CallResult => ({ ok: false, error: { code, message } });
const REVOKED = () => no("revoked", "This device is no longer paired with this host.");
const NO_BOT = () => no("not_found", "No such bot on this host.");
const CHANGED = () => no("changed", "This was changed on the computer meanwhile.");

/** The Mac's rule (renderer/rail-idle.ts `canIdle`, use-rail-actions.ts): the Main bot, Maintainer and sub bots have no pin or Idle. */
export function listable(bot: Pick<BotView, "role" | "parent" | "maintainer">): boolean {
  return bot.role !== "main" && bot.maintainer !== true && !bot.parent;
}

type Models = Map<RemoteEngine, ModelDiscovery>;

/** The last `ready` list of one bot's engine, the last failure (never in its place), and the read that is out. */
interface Held { list: ModelDiscovery | null; at: number; failed: ModelDiscovery | null; failedAt: number; reading: Promise<ModelDiscovery> | null }

// Held by the agent too: an app whose core keeps no lists starts an engine for every `engine.models`. Model names only,
// nothing of any device; who gets them is checked by each caller as before.
const held = new WeakMap<PrefsPort, Map<string, Held>>();

/** The list for this bot's engine: a held one at once, else the read that is (or now goes) out. */
function modelList(daemon: PrefsPort, botId: string, engine: RemoteEngine): ModelDiscovery | Promise<ModelDiscovery> {
  let lists = held.get(daemon);
  if (!lists) held.set(daemon, lists = new Map());
  const key = `${botId}:${engine}`;
  let entry = lists.get(key);
  if (!entry) lists.set(key, entry = { list: null, at: 0, failed: null, failedAt: 0, reading: null });
  const one = entry;
  const now = Date.now();
  const justFailed = one.failed !== null && now - one.failedAt < MODEL_FAILED_MS;
  if (!justFailed && !one.reading && (!one.list || now - one.at >= MODEL_FRESH_MS)) {
    const unread: ModelDiscovery = { status: "error", models: [], source: "", message: "" };
    one.reading = daemon.engineModels(botId, engine).catch(() => unread).then((found) => {
      one.reading = null;
      if (found.status === "ready") { one.list = found; one.at = Date.now(); one.failed = null; }
      else {
        one.failed = found; one.failedAt = Date.now();
        if (found.status === "signed-out") one.list = null;
      }
      return one.list ?? found;
    });
  }
  return one.list ?? one.reading ?? one.failed!;
}

/** Every engine's list, waited for. */
async function readModels(daemon: PrefsPort, botId: string, engines: RemoteEngine[]): Promise<Models> {
  return new Map(await Promise.all(engines.map(async (engine) => [engine, await modelList(daemon, botId, engine)] as const)));
}

/** The lists there are within `MODEL_WAIT_MS`: an engine still being read is left out. */
async function readyModels(daemon: PrefsPort, botId: string, engines: RemoteEngine[]): Promise<Models> {
  const models: Models = new Map();
  const reads = engines.map(async (engine) => { models.set(engine, await modelList(daemon, botId, engine)); });
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.all(reads), new Promise<void>((resolve) => { timer = setTimeout(resolve, MODEL_WAIT_MS); })]);
  clearTimeout(timer);
  // A copy: a list that comes later does not change this answer half way.
  return new Map(models);
}

/** The models an engine offers for this bot now (none when they could not be read). */
function offered(models: Models, engine: RemoteEngine): Array<{ id: string; name: string; isDefault: boolean; efforts: string[] | null }> {
  const list = models.get(engine);
  return list?.status === "ready" ? list.models.filter((model) => ModelId.safeParse(model.id).success).slice(0, MAX_MODELS) : [];
}

/** The engine's levels, narrowed to the model's; a model id that names its level fixes it (contract/efforts.ts). */
function effortOf(models: Models, engine: RemoteEngine, model: string | null, value: string | null): { value: string | null; levels: string[]; fixed?: true } {
  const named = modelIdEffort(engine, model);
  if (named) return { value: named, levels: [named], fixed: true };
  const list = offered(models, engine);
  const takes = list.find((one) => (model ? one.id === model : one.isDefault))?.efforts ?? null;
  return { value, levels: EFFORTS_BY_ENGINE[engine].filter((level) => !takes || takes.includes(level)) };
}

function engineSettings(view: BotSettingsView, models: Models, engine: RemoteEngine): RemoteEngineSettings {
  const workers = {
    claude: { model: view.subagentModel, effort: view.subagentEffort }, codex: { model: view.codexWorkers?.model, effort: view.codexWorkers?.effort },
    agy: { model: view.agyWorkerModel, effort: view.agyWorkerEffort },
  }[engine];
  const head = (engine === "claude" ? view.model : engine === "codex" ? view.codexModel : view.agyModel) ?? null;
  const route = effectiveWorkerRoute(engine, view.workerRoute, view.workerRoutes);
  const cross = !!route && route.engine !== engine;
  let routed: RemoteEngineSettings["routed"];
  if (route && (cross || route.model)) {
    // The computer's routing picks the workers' model: said, not changed from here.
    const picked = defaultWorkerModel(engine, route, view);
    const name = offered(models, picked.engine).find((model) => model.id === picked.model)?.name ?? picked.model;
    routed = { engine: picked.engine, name: name ? name.slice(0, NAME_CHARS) : null };
  }
  return {
    engine,
    models: offered(models, engine).map((model) => ({ id: model.id, name: model.name.slice(0, NAME_CHARS) })),
    ...(models.get(engine)?.status === "ready" ? {} : { noModels: true as const }),
    ...(models.has(engine) ? {} : { loading: true as const }),
    model: head,
    effort: effortOf(models, engine, head, view.efforts?.[engine] ?? view.effort ?? null),
    ...(routed ? { routed } : { workerModel: workers.model ?? null }),
    // As the Mac's panel: not for workers sent to another engine or given an effort by the routing.
    ...(cross || route?.effort ? {} : { workerEffort: effortOf(models, engine, workers.model ?? head, workers.effort ?? null) }),
  };
}

/** The bot's engines, the one that answers first. */
function enginesOf(view: BotSettingsView): RemoteEngine[] {
  const first = view.primaryEffective && view.engines.includes(view.primaryEffective) ? view.primaryEffective : view.engines[0]!;
  return [first, ...view.engines.filter((engine) => engine !== first)];
}

const has = (ids: readonly string[], botId: string) => ids.some((id) => id.toLowerCase() === botId.toLowerCase());

export async function readBotSettings(host: PrefsHost, botId: string): Promise<CallResult> {
  const bot = await host.bot(botId);
  if (!bot) return NO_BOT();
  const [view, look] = await Promise.all([host.daemon.botSettings(botId), host.daemon.look()]);
  const models = await readyModels(host.daemon, botId, enginesOf(view));
  if (!host.allowed(bot)) return REVOKED();
  // Its changes on the computer now come as change notices.
  host.daemon.follow(botId);
  const result: RemoteBotSettings = {
    botId,
    engines: enginesOf(view).map((engine) => engineSettings(view, models, engine)),
    ...(listable(bot) ? { list: { pinned: has(look.pinned, botId), ...(look.idle ? { idle: has(look.idle, botId) } : {}) } } : {}),
  };
  return { ok: true, result };
}

/** `bot.pin` / `bot.idle`: adds or takes out this bot's id only; every other id stays, in scope or not. */
export async function setListed(host: PrefsHost, key: "pinnedBots" | "idleBots", botId: string, value: boolean, was: boolean): Promise<CallResult> {
  await host.beforeDispatch?.();
  const bot = await host.bot(botId);
  // The lists are read last: the whole list is written back, so what the computer changes after this read is lost.
  const look = await host.daemon.look(true);
  // No await from here to the write.
  if (!bot) return NO_BOT();
  if (!host.allowed(bot)) return REVOKED();
  if (!listable(bot)) return no("forbidden", "This bot cannot be pinned or sent to Idle.");
  const list = key === "pinnedBots" ? look.pinned : look.idle;
  if (!list) return no("unavailable", "The computer's Botling has no Idle group.");
  const now = has(list, botId);
  if (now === value) return { ok: true, result: { botId } };
  if (now !== was) return CHANGED();
  // The Mac offers no pin on an idle bot.
  if (key === "pinnedBots" && look.idle && has(look.idle, botId)) return no("forbidden", "A bot in Idle cannot be pinned.");
  const rest = list.filter((id) => id.toLowerCase() !== botId.toLowerCase());
  return finish(botId, await host.daemon.write({ type: "settings.set", change: { key, value: value ? [...rest, bot.id.toUpperCase()] : rest } }, () => host.allowed(bot)));
}

/** `bot.configure` from a device: one field of one engine the bot runs, to a value offered for it now (or the default). */
export async function configureBot(host: PrefsHost, botId: string, engine: RemoteEngine, field: PrefField, value: string | null, was: string | null): Promise<CallResult> {
  const first = await host.bot(botId);
  if (!first) return NO_BOT();
  const engines = enginesOf(await host.daemon.botSettings(botId));
  if (!engines.includes(engine)) return no("changed", "That engine is no longer on for this bot.");
  // The read that can be slow first: what the values are compared with is read after it.
  const models = await readModels(host.daemon, botId, engines);
  await host.beforeDispatch?.();
  const [bot, view] = await Promise.all([host.bot(botId), host.daemon.botSettings(botId)]);
  // No await from here to the write.
  if (!bot) return NO_BOT();
  if (!host.allowed(bot)) return REVOKED();
  if (!view.engines.includes(engine)) return no("changed", "That engine is no longer on for this bot.");
  const shown = engineSettings(view, models, engine);
  const isModel = field === "model" || field === "workerModel";
  const slot = field === "model" ? shown.model : field === "workerModel" ? shown.workerModel : field === "effort" ? shown.effort : shown.workerEffort;
  if (slot === undefined) return no("forbidden", "The computer's worker routing decides this.");
  const now = typeof slot === "string" || slot === null ? slot : slot.value;
  if (now === value) return { ok: true, result: { botId } };
  if (now !== was) return CHANGED();
  if (!isModel && typeof slot === "object" && slot?.fixed) return no("bad_request", "The model sets this effort.");
  const levels = !isModel && typeof slot === "object" && slot ? slot.levels : [];
  if (value !== null && !(isModel ? shown.models.some((model) => model.id === value) : levels.includes(value))) {
    return no("bad_request", "The computer does not offer that value for this bot.");
  }
  return finish(botId, await host.daemon.write(configureCommand(botId, view, engine, field, value), () => host.allowed(bot)));
}

/** `bot.answer`: the Mac composer's engine pick, the bot's recipient from now on. */
export async function setAnswer(host: PrefsHost, botId: string, engine: RemoteEngine, was: RemoteEngine): Promise<CallResult> {
  if (!await host.bot(botId)) return NO_BOT();
  await host.beforeDispatch?.();
  const [bot, view] = await Promise.all([host.bot(botId), host.daemon.botSettings(botId)]);
  // No await from here to the write.
  if (!bot) return NO_BOT();
  if (!host.allowed(bot)) return REVOKED();
  if (!view.engines.includes(engine)) return no("engine_off", "That engine is no longer on for this bot.");
  const now = view.primaryEffective;
  if (now === engine) return { ok: true, result: { botId } };
  if (now !== was) return CHANGED();
  return finish(botId, await host.daemon.write({ type: "heads.answerWith", botId, to: engine }, () => host.allowed(bot)));
}

type Effort = NonNullable<BotSettingsView["effort"]> | null;

function configureCommand(botId: string, view: BotSettingsView, engine: RemoteEngine, field: PrefField, value: string | null): PrefsCommand {
  const effort = value as Effort;
  const base = { type: "bot.configure" as const, botId };
  if (field === "effort") return { ...base, efforts: { [engine]: effort } };
  if (engine === "claude") {
    return { ...base, ...(field === "model" ? { model: value } : field === "workerModel" ? { subagentModel: value } : { subagentEffort: effort }) };
  }
  if (engine === "agy") {
    return { ...base, ...(field === "model" ? { agyModel: value } : field === "workerModel" ? { agyWorkerModel: value } : { agyWorkerEffort: effort }) };
  }
  if (field === "model") return { ...base, codexModel: value };
  const workers = view.codexWorkers ?? { model: null, effort: null, fast: null };
  return { ...base, codexWorkers: field === "workerModel" ? { ...workers, model: value } : { ...workers, effort } };
}

/** botlingd's own words may name a path or a file: only its code goes to the device, with words of ours. */
function finish(botId: string, outcome: Exclude<DaemonOutcome, { state: "pending" }>): CallResult {
  if (outcome.state === "done") return { ok: true, result: { botId } };
  const { code } = outcome.error;
  if (code === "revoked") return REVOKED();
  return no(code, code === "unconfirmed" ? "Not sure it changed." : "The computer did not take the change.");
}
