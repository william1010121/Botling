// M7-O03a: the worker primitives a plugin may use (`workers.start`, `workers.send`, `workers.cancel`, the event
// `workerReport`), behind the named permission `orchestrate` and a quota. One class holds every check, so that each
// one runs before a worker is started (the plan of M7-O01, (c) and (d), with its review's F3 and F4):
//   1. the plugin declares `orchestrate`, `exec`, `files` and `bots` in package.json AND the user granted it
//      (`OrchestrationWorld.granted`; nobody has it unless the world says so: fail closed);
//   2. the workers a plugin has at work and has started in the last 24 hours are counted (a reservation, taken
//      synchronously before the first await). There is NO cap (2026-11-17 decision: "不限定，告警就好"): past a threshold
//      (WARN_AT, or settings' `world.quota`) the user gets one notice per crossing and the start still succeeds;
//   3. a plugin the bot wrote (not shipped, not installed from the catalog; unknown counts as written) gets an approval
//      card for every worker, unless the user installed it (2026-11-16: "install once, everything allowed": `world.installed`);
//      its answer is checked again once it comes (the plugin may have changed, the grant gone); cards of one plugin queue
//      (one open at a time, the rest wait their turn) instead of the second one failing;
//   4. the worker has no more rights than the plugin: no `machine`, `role`, `isolated_git`, `subagent_type` (the params
//      are strict), and the worker itself starts without the bot's skip-the-cards modes (ClaudeWorkers.startFor).
// M7-O04 (F6, G1, G2): a plugin that is not shipped cannot get a worker by having a bot start it either (`bots.send`, `bots.wake`): a worker
// the bot starts in a turn that began with such a plugin's message goes through the same checks (`admitHeard`; the plugin belongs to the
// turn, made with the message and never changed: `Turn.plugin`, M7-O05). A bot-written plugin also gets a card for every `workers.send`
// (a new instruction is a new worker's worth of trust), may only work on bots it made itself (both unless the user approved the plugin: `installed`), and has one card open at a time.
// No plugin gets Maintainer (the plugin library) as a target, except the one the user named (design-duel, 2026-11-18): the world decides (`workers`, which is told the plugin).
// The owner of every worker is the bot it runs for; this book only remembers which plugin started it (quota, who may
// send or cancel it, who hears its report). A cancel or a send for a worker the plugin did not start gets the same
// answer as for one that does not exist.
// M7-O03b: every worker and every message a plugin sends carries the plugin's name and hash (`StartedBy`: the ledger's
// `startedBy`, the name the user sees, a line before each message). When the plugin goes (disabled, removed, held back,
// or replaced by code with another hash), `reconcile` hands each of its workers back to core: the bot is, and always was,
// the owner, so the worker runs on and its report reaches the bot exactly as before; only the plugin's own copy of the
// report and its right to send or cancel end. It is synchronous, so it runs before the new plugin's host starts. A
// report the plugin is owed is kept until the host says it listens (`tell` answers false until then) and is told again
// after a restart; `pickUp` asks the core where each worker stands, so a run that ended while nobody was told is told
// once and a place is not held for a worker that is gone.
import type { WorkerCore, WorkerLedgerRecord } from "../worker-core";
import type { StartedBy } from "../worker-core/started-by";
import type { AppAnswer, AppQuestion } from "../plugins/types";

/** What a plugin must declare in package.json for `workers.start` (the user's grant is asked on top of these). */
export const ORCHESTRATE_NEEDS = ["orchestrate", "exec", "files", "bots"] as const;
/** Past these a plugin's starts raise one warning (never a refusal): more than 8 workers at once, or more than 60 started in 24 hours. */
export const WARN_AT = { atOnce: 8, perDay: 60 } as const;
/** The handoff argument that makes a worker one a plugin started: fewer rights than a worker the bot started itself (ClaudeWorkers.prepare). */
export const PLUGIN_STARTED = "pluginStarted";
/** Set (a symbol, so no JSON from a model can carry it) on a handoff this book already checked; `admitHeard` lets it through. */
export const ADMITTED = Symbol("plugin-workers admitted");
/** What a worker the bot starts for a plugin's message may be given (the same few things `workers.start` takes). */
const HEARD_KEYS: ReadonlySet<string> = new Set(["instructions", "prompt", "task", "name", "description", "group", "model", "effort", "engine"]);
const DAY = 86_400_000, KEEP = 7 * DAY, MAX_ENTRIES = 1_000, CARD_WAIT_MS = 600_000;
/** The most cards of one plugin at once, the open one included (a plugin that asks for more is refused, so cards cannot pile up). */
const CARDS_QUEUED_MAX = 8;

/** One bot's Claude-process worker host, as the world lends it (null/string from `workers`: why there is none). */
export interface WorkerPort {
  /** The bot's id as plugins name it. */
  id: string;
  start(args: Record<string, unknown>, startedBy?: StartedBy): Promise<{ task_id: string; run: number }>;
  send(taskId: string, text: string, startedBy?: StartedBy): Promise<{ ok: true; how: string; run: number } | { ok: false; reason: string }>;
  stop(taskId: string): Promise<boolean>;
  /** Where a worker stands now, from the core's ledger (null: no such worker). Absent: nothing can be picked up. */
  look?(taskId: string): { run: number; running: boolean; status: string; report: string; ownerId?: string | null; /** The bot has not been handed the last run's report yet (a next run would drop it). */ botOwed?: boolean } | null;
}

/** The plugin wire supports Claude workers, including the Claude adapter of another coordinator. */
export function startPluginWorker(core: WorkerCore, args: Record<string, unknown>, by?: StartedBy) {
  return core.handoff("claude-process", { ...args, [PLUGIN_STARTED]: true, [ADMITTED]: true }, by);
}

export function pluginWorkerState(record: WorkerLedgerRecord | undefined) {
  if (!record) return null;
  return { run: record.run, running: record.status === "running" || record.status === "new",
    status: record.status === "done" ? "completed" : record.status, report: record.report.text ?? "",
    ownerId: record.owner?.botId ?? null,
    botOwed: record.report.state === "pending" || record.report.state === "dispatching" };
}

export interface OrchestrationWorld {
  /** Whether the user granted this plugin `orchestrate` (its own sheet, like a tier raise); absent in the world: nobody. */
  granted(plugin: string): boolean;
  /** The port for a bot, or why not. `plugin` is the plugin asking (the world's per-plugin rules, e.g. who may target Maintainer); absent: no plugin is known, the strictest rules apply. */
  workers(bot: string, plugin?: string): WorkerPort | string;
  /**
   * Whether the user installed this plugin, i.e. pressed Allow for it once in Settings › Plugins (the same approval that lets its program
   * part run). 2026-11-16 decision: an installed plugin is fully allowed, so its workers start with no card per worker or message.
   * Asked at every use; absent, false or a throw: not installed, so a plugin the bot wrote gets its card (fail closed).
   */
  installed?(plugin: string): boolean;
  /** Whether the bot is one this plugin made (`profile.plugin`): a plugin the bot wrote works only on those. Absent: none is. */
  made?(plugin: string, bot: string): boolean;
  /** Where the warning starts (workers at once, workers a day); a limit nothing is refused at. Absent or invalid: WARN_AT. */
  quota?(): { atOnce?: number; perDay?: number };
}

/** What the core knows of a plugin now (null: not loaded or off). `identity` changes when its manifest does. */
export interface PluginFacts { name: string; identity: string; permissions: readonly string[]; botWritten: boolean }

export interface StartParams { bot: string; instructions: string; name?: string; group?: string; engine?: "claude"; model?: string; effort?: string }

/** A run's report the plugin has not been told yet (cut: the bot has the whole report; this is the plugin's copy). */
interface Owed { run: number; status: string; report: string }
interface Entry {
  plugin: string; bot: string; task: string | null; at: number; open: boolean; reported: number; stopped: boolean;
  /** The plugin's hash when it started this worker (absent: a book older than this). */
  hash?: string;
  /** Handed back to core: no longer this plugin's to send to, cancel or hear from; it still counts at work until it ends. */
  handed?: true;
  owed?: Owed[];
}
const OWED_KEEP = 3, OWED_TEXT = 8_000;

export interface PluginWorkersDeps {
  world: OrchestrationWorld;
  facts(plugin: string): PluginFacts | null;
  ask(question: AppQuestion): Promise<AppAnswer | null>;
  /** `workerReport` to the plugin that started the worker (only to it). `false`: its host did not take it now (it stays owed). */
  tell(plugin: string, event: "workerReport", data: Record<string, unknown>): unknown;
  log?(line: string): void;
  /** A warning for the user (a plugin's workers past the warning threshold). Absent: only logged. */
  warn?(plugin: string, text: string): void;
  /** The book on disk (absent: kept in memory only). */
  file?: { read(): string | null; write(text: string): void };
  now?(): number;
  cardWaitMs?: number;
}

/** One clean line: control characters and line breaks become spaces, cut to `max`. */
const oneLine = (text: string, max: number) => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim().slice(0, max);

export class PluginWorkers {
  private entries: Entry[] = [];
  private unreadable = false;
  /** O05: the entries a `workers.send` is awaiting the port for (how many each): nothing closes such an entry, its run is coming. Not persisted. */
  private readonly sending = new Map<Entry, number>();
  /** O05: the entries a `workers.cancel` is awaiting the stop for; a send for such an entry is refused (the model's SendAsk needs ~stopping). Not persisted. */
  private readonly stopping = new Set<Entry>();

  constructor(private readonly deps: PluginWorkersDeps) {
    let text: string | null = null;
    try { text = deps.file?.read() ?? null; } catch { this.unreadable = true; }
    if (text === null) return;
    try {
      const rows: unknown = JSON.parse(text);
      if (!Array.isArray(rows)) throw new Error("not a list");
      for (const row of rows as Record<string, unknown>[]) {
        if (typeof row.plugin === "string" && typeof row.bot === "string" && (typeof row.task === "string" || row.task === null) && typeof row.at === "number") {
          // A reservation that never got its task id was cut off by the last stop: it counts for the day, not as at work.
          const owed = Array.isArray(row.owed) ? (row.owed as Record<string, unknown>[]).filter((o) => Number.isSafeInteger(o.run) && typeof o.status === "string" && typeof o.report === "string").map((o) => ({ run: o.run as number, status: o.status as string, report: o.report as string })).slice(-OWED_KEEP) : [];
          const open = row.open === true && row.task !== null;
          this.entries.push({
            // O05: a cancel under way when the app went away left `stopped` on an open row; after a restart nothing is under way, and a row
            // that kept the mark would be skipped by `pickUp` and `ended` for ever (its place held, its run never told). A closed row keeps it.
            plugin: row.plugin, bot: row.bot, task: row.task, at: row.at, open, reported: typeof row.reported === "number" ? row.reported : 0, stopped: row.stopped === true && !open,
            ...(typeof row.hash === "string" ? { hash: row.hash } : {}), ...(row.handed === true ? { handed: true as const } : {}), ...(owed.length ? { owed } : {}),
          });
        }
      }
    } catch { this.unreadable = true; }
  }

  private now() { return this.deps.now?.() ?? Date.now(); }

  private save() {
    const now = this.now();
    this.entries = this.entries.filter((entry) => entry.open || entry.at > now - KEEP);
    // Over the most: the oldest rows that nothing needs go, first those older than a day, then (with no cap since 2026-11-17 a
    // plugin can start any number in a day) closed rows of the last day, which only the day's warning counts. A row at work
    // or one with a report owed is never the one forgotten.
    let excess = this.entries.length - MAX_ENTRIES;
    for (const dayToo of [false, true]) {
      if (excess <= 0) break;
      this.entries = this.entries.filter((entry) => {
        if (excess <= 0 || entry.open || (!dayToo && entry.at > now - DAY) || entry.owed?.length) return true;
        excess -= 1;
        return false;
      });
    }
    this.deps.file?.write(JSON.stringify(this.entries));
  }

  /** The checks every use makes (also again after the card's answer): declared, granted, and still the plugin asked about. */
  private allowed(plugin: string, identity?: string): PluginFacts {
    const facts = this.deps.facts(plugin);
    if (!facts) throw new Error("That plugin is not running.");
    const missing = ORCHESTRATE_NEEDS.filter((need) => !facts.permissions.includes(need));
    if (missing.length) throw new Error(`Starting workers needs the ${ORCHESTRATE_NEEDS.map((need) => `"${need}"`).join(", ")} permissions in package.json (missing: ${missing.join(", ")}).`);
    if (!this.deps.world.granted(plugin)) throw new Error("Starting workers needs your permission: this plugin has not been allowed to orchestrate workers.");
    if (identity !== undefined && facts.identity !== identity) throw new Error("The plugin changed while its worker waited for your answer. Nothing was started.");
    return facts;
  }

  /** Where the warnings start. No maximum: a bigger number in settings just warns later. */
  private quota() {
    const given = this.deps.world.quota?.() ?? {};
    const pick = (value: number | undefined, fallback: number) => (Number.isInteger(value) && value! >= 1 ? value! : fallback);
    return { atOnce: pick(given.atOnce, WARN_AT.atOnce), perDay: pick(given.perDay, WARN_AT.perDay) };
  }

  /** Which plugins are past which threshold now, so a warning comes once per crossing (the flag clears when the count is back under). */
  private readonly warned = new Map<string, { atOnce: boolean; perDay: boolean }>();

  private counts(plugin: string) {
    const mine = this.entries.filter((entry) => entry.plugin === plugin);
    return { open: mine.filter((entry) => entry.open).length, day: mine.filter((entry) => entry.at > this.now() - DAY).length };
  }

  /** Called before a place is taken: a plugin that has dipped back under a threshold since its last warning may be warned again when it crosses once more. */
  private rearm(plugin: string) {
    try {
      const flags = this.warned.get(plugin);
      if (!flags) return;
      const { atOnce, perDay } = this.quota();
      const { open, day } = this.counts(plugin);
      if (open <= atOnce) flags.atOnce = false;
      if (day <= perDay) flags.perDay = false;
    } catch { /* counting for a warning never stops a worker */ }
  }

  /**
   * Counts the plugin's workers (reservations included) and warns the user once each time it goes past a threshold: more than `atOnce`
   * at work, or more than `perDay` started in 24 hours. Nothing is refused. Called after a place is taken; never throws.
   */
  private warnIfPast(plugin: string) {
    try {
      const { atOnce, perDay } = this.quota();
      const { open, day } = this.counts(plugin);
      const flags = this.warned.get(plugin) ?? { atOnce: false, perDay: false };
      this.warned.set(plugin, flags);
      const shown = oneLine(plugin, 100);
      const say = (text: string) => { this.deps.log?.(text); try { this.deps.warn?.(plugin, text); } catch { /* a notice that fails must not undo a start */ } };
      if (open > atOnce && !flags.atOnce) { flags.atOnce = true; say(`The plugin "${shown}" now has ${open} workers at work at once (more than ${atOnce}). They all run; this is only a warning.`); }
      if (day > perDay && !flags.perDay) { flags.perDay = true; say(`The plugin "${shown}" has started ${day} workers in the last 24 hours (more than ${perDay}). They all run; this is only a warning.`); }
    } catch { /* counting for a warning never stops a worker */ }
  }

  /**
   * One card open at a time per plugin (G2); a card asked meanwhile waits its turn (a queue, 2026-11-16) rather than failing, so a plugin
   * that starts two workers at once gets two cards, one after the other. `tail` settles when the last card in line is done. A plugin with
   * more than CARDS_QUEUED_MAX cards in line is refused, so they cannot pile up.
   */
  private readonly cardLines = new Map<string, { tail: Promise<void>; inLine: number }>();

  /** Whether the user installed `plugin`: no card is needed (a world that cannot say, or throws: not installed). */
  private installed(plugin: string): boolean {
    try { return this.deps.world.installed?.(plugin) === true; } catch { return false; }
  }

  private async card(facts: PluginFacts, botId: string, params: StartParams, sending = false): Promise<boolean> {
    const line = this.cardLines.get(facts.name) ?? { tail: Promise.resolve(), inLine: 0 };
    if (line.inLine >= CARDS_QUEUED_MAX) throw new Error(`This plugin already has ${CARDS_QUEUED_MAX} workers waiting for your answer. Nothing was started.`);
    this.cardLines.set(facts.name, line);
    line.inLine++;
    const before = line.tail;
    let release!: () => void;
    line.tail = new Promise<void>((resolve) => { release = resolve; });
    let timer: NodeJS.Timeout | undefined;
    try {
      await before; // `tail` only ever resolves: the card in front is done, answered or not
      // Authority at this card's turn (L-008): a plugin removed, revoked or changed while it waited raises no card (its error is the
      // caller's), and one the user allowed in Settings › Plugins meanwhile needs none (the caller checks the plugin again either way).
      this.allowed(facts.name, facts.identity);
      if (this.installed(facts.name)) return true;
      // The text is made when it is this card's turn: nothing it shows is older than the card before it.
      const text = `The plugin "${oneLine(facts.name, 100)}" (${facts.identity.slice(0, 12)}, written by a bot) wants to ${sending ? "give a worker new instructions" : "start a worker"} for ${JSON.stringify(oneLine(botId, 100))}: ${JSON.stringify(oneLine(params.name ?? "", 100))}.\nIt would read and write files and run programs in that bot's folder.\nInstructions: ${JSON.stringify(oneLine(params.instructions, 400))}${params.model ? `\nModel: ${JSON.stringify(oneLine(params.model, 60))}` : ""}`;
      const answer = await Promise.race([
        this.deps.ask({ text, choices: [{ label: "Allow once" }, { label: "Refuse" }], typed: false }).catch(() => null),
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), this.deps.cardWaitMs ?? CARD_WAIT_MS); }),
      ]);
      return !!answer && "index" in answer && answer.index === 0;
    } finally {
      clearTimeout(timer);
      line.inLine--;
      if (line.inLine === 0) this.cardLines.delete(facts.name);
      release();
    }
  }

  /**
   * G1: a plugin the bot wrote works on the bots it made, not on the user's own, unless the user approved it (`installed`: its
   * program part is allowed to run, the one Allow of Settings › Plugins): then it works on any of the user's bots (2026-11-16).
   * Asked at every use; no answer, an error or false is "not approved".
   */
  private mayWorkOn(facts: PluginFacts, botId: string) {
    if (facts.botWritten && !this.installed(facts.name) && !this.deps.world.made?.(facts.name, botId)) throw new Error("A plugin a bot wrote may only start workers on bots it made itself. Nothing was started.");
  }

  /** The checks before a worker's room is taken: the record is readable, the plugin is allowed. */
  private gate(plugin: string): PluginFacts {
    if (this.unreadable) throw new Error("The record of the workers plugins started could not be read, so none is started. Nothing was started.");
    const facts = this.allowed(plugin);
    // A place held for a worker that has ended (or is gone) without this book hearing of it is free before the room is counted.
    this.pickUp();
    return facts;
  }

  /** The card (for a plugin a bot wrote), the place taken, then `go`; the place is given back if `go` fails. Shared by `start` and `admitHeard`. */
  private async launched(facts: PluginFacts, botId: string, params: StartParams, go: (startedBy: StartedBy) => Promise<{ task_id: string; run: number }>): Promise<{ taskId: string; run: number }> {
    if (facts.botWritten && !this.installed(facts.name)) {
      if (!(await this.card(facts, botId, params))) throw new Error("You did not allow this worker. Nothing was started.");
      // Authority at use: what the card showed is still true.
      this.allowed(facts.name, facts.identity);
    }
    const entry: Entry = { plugin: facts.name, bot: botId, task: null, at: this.now(), open: true, reported: 0, stopped: false, hash: facts.identity };
    // Re-armed here, right before the place is taken (not in `gate`): a card may wait minutes, and a count that dipped under the
    // threshold meanwhile and is crossed again by this place is a new crossing, told again.
    this.rearm(facts.name);
    this.entries.push(entry);
    this.warnIfPast(facts.name);
    const forget = () => { this.entries = this.entries.filter((candidate) => candidate !== entry); this.persist(); };
    // The reservation is written before the worker starts: a write that fails starts nothing (fail closed).
    try { this.save(); } catch (error) { this.entries = this.entries.filter((candidate) => candidate !== entry); throw error; }
    let started: { task_id: string; run: number };
    try {
      started = await go({ plugin: facts.name, hash: facts.identity });
    } catch (error) {
      forget();
      throw error;
    }
    // The worker runs now. A write that fails here does not undo it: it stays counted and the plugin's, and the next write keeps it.
    entry.task = started.task_id;
    this.persist();
    return { taskId: started.task_id, run: started.run };
  }

  /** `workers.start`: every check, then the worker. Returns the task id and run. */
  async start(plugin: string, params: StartParams): Promise<{ taskId: string; run: number }> {
    const facts = this.gate(plugin);
    const port = this.deps.world.workers(params.bot, plugin);
    if (typeof port === "string") throw new Error(port);
    this.mayWorkOn(facts, port.id);
    const args: Record<string, unknown> = { instructions: params.instructions, name: oneLine(params.name ?? "", 200) || undefined, ...(params.group ? { group: oneLine(params.group, 80) } : {}), ...(params.model ? { model: params.model } : {}), ...(params.effort ? { effort: params.effort } : {}) };
    return this.launched(facts, port.id, params, (by) => port.start(args, by));
  }

  /**
   * F6: a worker the bot's own model starts (`app_handoff`) in a turn that began with `plugin`'s message goes through the checks of
   * `workers.start`, whatever the message said, and starts as one a plugin started (fewer rights). `run` is the handoff itself.
   * A handoff this book made (`ADMITTED`) is not checked twice.
   */
  async admitHeard<T extends { task_id: string; run: number }>(plugin: string, botId: string, kind: string, args: Record<string, unknown>, run: (startedBy?: StartedBy) => Promise<T>): Promise<T> {
    if ((args as Record<symbol, unknown>)[ADMITTED] === true) return run();
    if (kind !== "claude-process") throw new Error("This turn began with a plugin's message, and a plugin's worker must be a Claude-process worker. Nothing was started.");
    const stray = Object.keys(args).find((key) => !HEARD_KEYS.has(key));
    if (stray || (args.engine !== undefined && args.engine !== "claude")) throw new Error(`This turn began with a plugin's message: a worker started now takes only instructions, name, group, model and effort ("${stray ?? "engine"}" is not accepted). Nothing was started.`);
    const text = (key: string) => (typeof args[key] === "string" ? (args[key] as string) : undefined);
    const params: StartParams = { bot: botId, instructions: text("instructions") ?? text("prompt") ?? text("task") ?? "", name: text("name") ?? text("description"), group: text("group"), model: text("model"), effort: text("effort") };
    const facts = this.gate(plugin);
    const port = this.deps.world.workers(botId, plugin);
    if (typeof port === "string") throw new Error(port);
    this.mayWorkOn(facts, port.id);
    args[PLUGIN_STARTED] = true;
    let started: T | undefined;
    await this.launched(facts, port.id, params, async (by) => (started = await run(by)));
    return started!;
  }

  /**
   * M7-O05 (item 5): `app_send_message` in a turn that began with `plugin`'s message. A new instruction for a worker is a plugin's only for its own worker (this book's
   * entry, this very version of it) and while the user has it allowed to orchestrate; anything else is refused and nothing is sent. What is allowed is sent as the
   * plugin's own `workers.send` (its card, its quota), so those checks stay in that one place.
   */
  async admitMessage(plugin: string, taskId: string, message: string, receiving?: (run: number) => boolean): Promise<{ run: number; how: string }> {
    try {
      this.mine(plugin, taskId);
      this.allowed(plugin);
    } catch {
      throw new Error("This turn began with a plugin's message: a message may only go to a worker that plugin started, while it is allowed to orchestrate. Nothing was sent.");
    }
    return this.send(plugin, taskId, message, receiving);
  }

  /**
   * The worker this plugin (this very version of it) started and still owns the right to, or the one answer for "not
   * yours" and "not there" (nothing says which): a worker handed back, or started by another hash, is not its.
   */
  private mine(plugin: string, taskId: string): Entry {
    const entry = this.entries.find((candidate) => candidate.plugin === plugin && candidate.task === taskId && !candidate.handed);
    if (!entry || entry.hash === undefined || entry.hash !== this.deps.facts(plugin)?.identity) throw new Error("No such worker.");
    return entry;
  }

  async send(plugin: string, taskId: string, message: string, receiving?: (run: number) => boolean): Promise<{ run: number; how: string }> {
    const entry = this.mine(plugin, taskId);
    const facts = this.allowed(plugin);
    let port = this.deps.world.workers(entry.bot, entry.plugin);
    if (typeof port === "string") throw new Error(port);
    this.refuseWhileStopping(entry);
    const before = this.refuseWhileBotOwed(port, taskId, receiving);
    // G1: a new instruction is asked about again for a plugin a bot wrote (and only on a bot it made), as a new worker is.
    if (facts.botWritten) {
      this.mayWorkOn(facts, port.id);
      if (!this.installed(facts.name)) {
        const approved = before && { run: before.run, ownerId: before.ownerId };
        const botId = port.id;
        if (!(await this.card(facts, botId, { bot: botId, instructions: message }, true))) throw new Error("You did not allow this message to the worker. Nothing was sent.");
        this.allowed(plugin, facts.identity);
        // A revoke followed by a regrant restores the grant but does not undo the hand-back of this task.
        if (this.mine(plugin, taskId) !== entry) throw new Error("No such worker.");
        port = this.deps.world.workers(entry.bot, entry.plugin);
        if (typeof port === "string") throw new Error(port);
        if (port.id !== botId) throw new Error("The worker's host changed during approval. Nothing was sent.");
        this.mayWorkOn(facts, port.id);
        this.refuseWhileStopping(entry);
        const current = this.refuseWhileBotOwed(port, taskId, receiving);
        if (approved && (!current || current.run !== approved.run || current.ownerId !== approved.ownerId))
          throw new Error("The worker's owner or run changed during approval. Nothing was sent.");
      }
    }
    // A run into a worker that is idle takes a place again: counted for the at-once warning like a new one (not the daily count).
    const wasOpen = entry.open;
    if (!wasOpen) {
      this.rearm(plugin);
      entry.open = true;
      entry.stopped = false;
      this.warnIfPast(plugin);
    }
    // O05: from here until the port answers nothing closes the entry (a `pickUp` of another start's gate or a host registering would see the
    // old run ended and told, and free the place the new run is about to take).
    this.sending.set(entry, (this.sending.get(entry) ?? 0) + 1);
    let sent: Awaited<ReturnType<WorkerPort["send"]>>;
    try {
      sent = await port.send(taskId, message, { plugin: facts.name, hash: facts.identity }).catch((error: Error) => ({ ok: false as const, reason: error.message }));
    } finally {
      const left = (this.sending.get(entry) ?? 1) - 1;
      if (left > 0) this.sending.set(entry, left); else this.sending.delete(entry);
    }
    if (!sent.ok) {
      entry.open = wasOpen;
      throw new Error(sent.reason);
    }
    this.save();
    return { run: sent.run, how: sent.how };
  }

  private refuseWhileStopping(entry: Entry) {
    if (this.stopping.has(entry)) throw new Error("This worker is being cancelled. Try again in a moment. Nothing was sent.");
  }

  /** Checks report authority at use and returns the task identity for an approval that may wait. */
  private refuseWhileBotOwed(port: WorkerPort, taskId: string, receiving?: (run: number) => boolean) {
    if (!port.look && !receiving) return;
    try {
      const state = port.look?.(taskId);
      // The coordinator's proof expires with its report turn or run. A port that can look must confirm the task.
      if (state && (receiving ? receiving(state.run) : state.botOwed !== true)) return state;
    } catch { /* an unreadable task also refuses */ }
    throw new Error("The bot has not taken this worker's last report yet, and a new run would drop it. Try again in a moment. Nothing was sent.");
  }

  async cancel(plugin: string, taskId: string): Promise<{ stopped: boolean }> {
    const entry = this.mine(plugin, taskId);
    const port = this.deps.world.workers(entry.bot, entry.plugin);
    if (typeof port === "string") throw new Error(port);
    // O05 (the model's CancelAsk needs no send in flight): a stop now could end the run the send is about to start, and the send's answer would
    // then reopen what the stop closed. Refused; the plugin asks again once the send has returned.
    if (this.sending.has(entry)) throw new Error("A message to this worker is being sent. Try again in a moment. Nothing was cancelled.");
    // Marked before the stop is awaited: the run's end that comes while the stop is under way is the cancel's, not a report.
    const was = entry.stopped;
    entry.stopped = true;
    this.stopping.add(entry);
    let stopped = false;
    try { stopped = await port.stop(taskId); } catch (error) { entry.stopped = was; throw error; } finally { this.stopping.delete(entry); }
    if (stopped) {
      // Once: a second cancel finds it closed and gives nothing back twice.
      entry.open = false;
      this.persist();
    } else {
      // Not at work any more (it ended on its own first): that end is a report like any other, from the core's ledger.
      entry.stopped = was;
      this.pickUp();
    }
    return { stopped };
  }

  /** A worker's run ended (the core's own event): its plugin hears it, at most once per run, and its place is free. */
  ended(taskId: string, run: number, status: string, report: string) {
    const entry = this.entries.find((candidate) => candidate.task === taskId);
    if (!entry || entry.stopped) return;
    if (entry.handed) {
      // Handed back: the bot has the report; the plugin is not told, and the place it held is free.
      if (entry.open && run >= entry.reported) { this.shut(entry); this.persist(); }
      return;
    }
    if (entry.reported >= run) return;
    this.owe(entry, run, status, report);
  }

  /** A run to tell its plugin: the cursor and the copy are written first, then it is told, then it is no longer owed. */
  private owe(entry: Entry, run: number, status: string, report: string) {
    entry.reported = run;
    this.shut(entry);
    entry.owed = [...(entry.owed ?? []), { run, status, report: report.slice(0, OWED_TEXT) }].slice(-OWED_KEEP);
    try { this.save(); } catch { return; }
    this.flush(entry);
  }

  /** Tells what the plugin is owed, oldest first, until its host does not take one; then the book says what is left. */
  private flush(entry: Entry) {
    const owed = entry.owed;
    if (!owed?.length || entry.handed || !this.mayHear(entry)) return;
    let told = 0;
    for (const item of owed) {
      let taken = false;
      try { taken = this.deps.tell(entry.plugin, "workerReport", { botId: entry.bot, taskId: entry.task, run: item.run, status: item.status, report: item.report, startedBy: entry.plugin }) !== false; } catch { taken = false; }
      if (!taken) break;
      told += 1;
    }
    if (!told) return;
    entry.owed = owed.slice(told);
    if (!entry.owed.length) delete entry.owed;
    this.persist();
  }

  /**
   * Authority at use (each tell, also after a restart): the plugin is still the version that started the worker and
   * still has its grant. Not now: the copy stays owed (a hand-back drops it; a grant given back tells it).
   */
  private mayHear(entry: Entry): boolean {
    try { return entry.hash !== undefined && this.deps.facts(entry.plugin)?.identity === entry.hash && this.granted(entry.plugin); } catch { return false; }
  }

  /** Frees an entry's place, unless a `workers.send` for it is in flight (its next run would then run with no place held). */
  private shut(entry: Entry) {
    if (!this.sending.has(entry)) entry.open = false;
  }

  private persist() {
    try { this.save(); } catch (error) { this.deps.log?.(`plugin workers: the book was not saved: ${(error as Error).message}`); }
  }

  /** What is owed to plugins is told again (their host came up and listens now). */
  redeliver() {
    for (const entry of this.entries) this.flush(entry);
  }

  /**
   * The unload hook (the plugin was disabled, removed, held back, is another version now, or lost its `orchestrate` grant): each of its workers goes
   * back to core. Synchronous, so the caller can run it before the new version's host starts.
   */
  reconcile() {
    let changed = false;
    for (const entry of this.entries) {
      if (entry.handed) continue;
      const facts = this.deps.facts(entry.plugin);
      if (facts && entry.hash === facts.identity && this.granted(entry.plugin)) continue;
      entry.handed = true;
      delete entry.owed;
      changed = true;
    }
    if (changed) this.persist();
  }

  /** A bot was removed: each entry on it is closed (the place is free, nothing is owed, the plugin can no longer send to it or cancel it). */
  botGone(bots: readonly string[]) {
    let changed = false;
    for (const entry of this.entries) {
      if (!bots.includes(entry.bot) || (entry.handed && !entry.open)) continue;
      entry.handed = true;
      entry.open = false;
      delete entry.owed;
      changed = true;
    }
    if (changed) this.persist();
  }

  private granted(plugin: string): boolean {
    try { return this.deps.world.granted(plugin) === true; } catch { return false; }
  }

  /**
   * After a restart (or when a host comes up): asks the core where each worker still counted at work stands. One that
   * ended while nobody was told is told once; one that is gone frees its place; one still running stays. Synchronous:
   * nothing else runs between a look and what it changes, so an end the core reports meanwhile cannot be told twice.
   */
  pickUp() {
    if (this.unreadable) return;
    for (const entry of [...this.entries]) {
      if (!entry.open || entry.task === null || entry.stopped) continue;
      let seen: ReturnType<NonNullable<WorkerPort["look"]>>;
      try {
        const port = this.deps.world.workers(entry.bot, entry.plugin);
        if (typeof port === "string" || !port.look) continue;
        seen = port.look(entry.task);
      } catch { continue; }
      if (seen === null) { this.shut(entry); this.persist(); continue; }
      if (seen.running) continue;
      if (entry.handed || seen.run <= entry.reported) { this.shut(entry); this.persist(); } else this.owe(entry, seen.run, seen.status, seen.report);
    }
    this.redeliver();
  }
}
