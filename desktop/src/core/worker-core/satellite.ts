// R12 · Primary routing: workers on a satellite's `botlingd`, reached over its peer link (R09), as one more worker
// adapter of the shared worker core. Its runs are the core's runs: the satellite's `peer:` entries become the same
// `WorkerEvent`s a local worker emits, so the report reaches the coordinator like every `<app_task_result>`.
//
// The rules this file keeps (cards.md R12; design P):
// - The worker ledger row holds the run's key (`engineData.satellite.key`) BEFORE any `peer.worker.start` is sent, and
//   the satellite keeps one worker per key: a start replayed after a restart (or a lost answer) never makes a second
//   worker (CS-11). A run found interrupted at load is taken up again as the same run (`WorkerCore.reattach`).
// - A cancel is recorded here first (the run leaves `runs`, synchronously), and every check that lets a send go ahead (not cancelled, the switch
//   on, the satellite still registered and linked, no setup in progress) is made again right before the send, after
//   every await (CS-02). A cancel while the satellite was offline therefore never lets a start out.
// - `host` comes only from a head (core.ts handoffNow + `HEAD_HANDOFF`), never with isolated_git / role /
//   subagent_type / artifact; the engine's own row of ENGINE_CAPABILITIES decides what it may run (no engine-name branch).
// - A key the satellite once answered for (`created` on a start, `accepted` on a send, or named in a status) and now
//   calls `unknown` ends the run (interrupted there), never a new start or send. A satellite removed mid-run ends its
//   runs `gone`, with a report.
// - A cancel names the whole worker there (R11: the key of any of its runs), so a late replay of an earlier run's cancel would stop
//   a later run: no command for a worker goes while a cancel of it is unanswered (review R12).
// - Entries the satellite sends again (a stream rotate re-sends acked ones under a new logId) are applied once per run:
//   the same seq with the same body is taken once (review R12; a report ends the run, so a second is never applied).
import { machineInstructions } from "../prompt-arch/machine-words";
import { createHash } from "node:crypto";
import { z, type ZodType } from "zod";
import { MAX_WORDS } from "./core-types";
import {
  Command, PeerCancelResult, PeerEventBody, PeerInterruptedBody, PeerNoteBody, PeerReportBody, PeerSendResult, PeerStartResult, PeerStatusResult,
  PEER_STATUS_MAX, type SatelliteHostView,
} from "../../contract";
import { ENGINE_CAPABILITIES } from "../agent/capabilities";
import type { Engine } from "../heads";
import { type HandoffRequest, type RecoverResult, type WorkerAdapter } from "./adapter";
import type { RunEnd, RunHandle, WorkerEvent } from "./events";
import type { WorkerLedgerRecord } from "./ledger";

export const SATELLITE_ADAPTER = "satellite-peer" as const;

/** `sha256(JSON.stringify([primary serverId, bot id, task_id, run]))`: the run's key (contract/peer.ts `PeerKey`). */
export function peerRunKey(serverId: string, botId: string, taskId: string, run: number): string {
  return createHash("sha256").update(JSON.stringify([serverId, botId, taskId, run])).digest("hex");
}

/** Where a satellite stands for its runs now. `gone`: no longer in the registry (removed). */
export type SatelliteState = "live" | "offline" | "gone";

/** A `host` place as the live link offers it now (R13 lists them; R04 registry + R09 `offers()`). */
export interface SatellitePlace { satelliteId: string; folder: string; engines: readonly string[] }

/**
 * R13: one place `app_list_models` lists while the switch is on (`places`), the very names `place()` takes now:
 * `<satellite name>/<folder label>`, the folder's path on that machine and the engines it offers there.
 */
export interface SatellitePlaceView { place: string; path: string; engines: string[] }

/** R13: the most places `app_list_models` lists (outside text: each part is one clean line, capped by the source). */
export const PLACES_MAX = 64;

/** The narrow host this adapter takes (S4): never `Core`, never the link objects themselves. */
export interface SatelliteWorkersHost {
  /** This primary's serverId (the key's first part). */
  serverId(): string;
  /** The bot these workers belong to: its id (the satellite keeps one owner per primary bot id, R10) and name. */
  bot(): { id: string; name: string };
  /** The bot's own worker permission setting, sent as local workers get it (R10). */
  bypassPermissions(): boolean;
  /** The experimental switch (`experimentalSatellites`), read now. */
  enabled(): boolean;
  /** `<satellite name>/<folder label>` as offered now, or why it is not. */
  place(host: string): SatellitePlace | { error: string };
  /** The satellite's state now. */
  state(satelliteId: string): SatelliteState;
  /** R19 seam: a refusal while the satellite's setup is in progress (absent: none). */
  setupRefusal?(satelliteId: string): string | undefined;
  /** The user's instructions for that satellite, read now; "" when none. Absent: none. */
  machinePrompt?(satelliteId: string): string;
  /** One peer command over the satellite's link (R09 `PeerLink.request`); errors carry `kind` (PeerLinkError). */
  request<T>(satelliteId: string, cmd: Command, result: ZodType<T>): Promise<T>;
  log(line: string): void;
}

/**
 * R12-wire: what the server (botlingd) gives the core for satellite workers, shared by every bot (S4: no registry, link
 * or routing object crosses into core/). A bot's adapter is the source plus that bot's own `bot()`,
 * `bypassPermissions()` and the switch (`enabled`, read from settings by the core).
 */
export interface SatelliteWorkersSource extends Omit<SatelliteWorkersHost, "bot" | "bypassPermissions" | "enabled" | "machinePrompt"> {
  /**
   * R13: every place `place()` would accept now (the same registry, live links and welcome offers, so the list and the
   * refusal agree). Absent: none.
   */
  places?(): SatellitePlaceView[];
  /** The adapter takes the satellites' `peer:` entries, relinks and removals from now on; the answer stops that. */
  follow(adapter: SatelliteWorkerAdapter, core: Pick<SatelliteCoreHost, "all">): () => void;
}

/** One bot's host: the shared source plus that bot's own parts (bot/workers.ts `satelliteAdapter`). */
export function satelliteWorkersHost(
  source: SatelliteWorkersSource, own: Pick<SatelliteWorkersHost, "bot" | "bypassPermissions" | "enabled" | "log" | "machinePrompt">,
): SatelliteWorkersHost {
  return {
    serverId: () => source.serverId(),
    bot: () => own.bot(),
    bypassPermissions: () => own.bypassPermissions(),
    enabled: () => own.enabled(),
    machinePrompt: (satelliteId) => own.machinePrompt?.(satelliteId) ?? "",
    place: (host) => source.place(host),
    state: (satelliteId) => source.state(satelliteId),
    setupRefusal: (satelliteId) => source.setupRefusal?.(satelliteId),
    request: (satelliteId, cmd, result) => source.request(satelliteId, cmd, result),
    log: (line) => own.log(line),
  };
}

/**
 * R13 · Whether this bot's head may name a `host` now (design P phase 1): a Claude coordinator (read as its capability
 * row: workers in their own process, ClaudeWorkers; no engine name), botlingd gives a source, and the switch is on. The
 * adapter follows it when the core is made; the head's `host` parameter and `places` also need that core to have the
 * adapter (`satelliteCoreTakesHost`). The Codex and agy heads have no satellite adapter yet, so neither gets either
 * (CS-18).
 */
export function satelliteHandoffOn(
  coordinator: Engine, options: { satelliteWorkers?: SatelliteWorkersSource; satellitesEnabled?(): boolean },
): boolean {
  return ENGINE_CAPABILITIES[coordinator].workersRunIn === "own-process" && !!options.satelliteWorkers && options.satellitesEnabled?.() === true;
}

/** Review R13: the worker cores a satellite adapter was bound to (a core made while the switch was off has none). */
const HOST_CORES = new WeakSet<object>();
/**
 * Review R13 (CS-18): whether `host` can reach a satellite adapter on this core. The switch read when the core was
 * made decides it for that core's life (R12-wire's CS-19 shortcut: a switch turned on later takes workers from the next
 * start), so a head started after that must not offer `host` its core would refuse.
 */
export function satelliteCoreTakesHost(core: object | null | undefined): boolean {
  return !!core && HOST_CORES.has(core);
}

/**
 * R12-wire (design P phase 1, bot/workers.ts): a Claude bot's satellite adapter, made only while the switch is on and
 * botlingd gives a source (else none: `host` is refused before anything is recorded, core.ts `route`). `bind` follows
 * the satellites' entries BEFORE the interrupted runs are taken up again (none is read while no adapter follows it,
 * CS-13); the core's close stops following.
 */
export function satelliteAdapterFor(
  coordinator: Engine,
  bot: {
    readonly options: {
      satelliteWorkers?: SatelliteWorkersSource; satellitesEnabled?(): boolean; launch?: () => { claudeBypassPermissions?: boolean };
      machinePrompt?: (satelliteId?: string) => string;
    };
    readonly id: string; readonly profile: { readonly name: string }; log(line: string): void;
    /** R16: the bot's badges, told when a satellite's state may have changed (SubagentBook.satelliteChanged). */
    readonly subagents?: { readonly satelliteChanged?: (satelliteId: string) => void };
  },
): { adapters: SatelliteWorkerAdapter[]; bind(core: SatelliteCoreHost): void } {
  const options = bot.options;
  const source = options.satelliteWorkers;
  const enabled = () => options.satellitesEnabled?.() === true;
  // Phase 1: Claude heads only (satelliteHandoffOn reads the capability row: workers in their own process, no engine name).
  if (!satelliteHandoffOn(coordinator, options) || !source) return { adapters: [], bind: () => undefined };
  const adapter = new SatelliteWorkerAdapter("claude", satelliteWorkersHost(source, {
    bot: () => ({ id: bot.id, name: bot.profile.name }), enabled, log: (line) => bot.log(line),
    machinePrompt: (satelliteId) => options.machinePrompt?.(satelliteId) ?? "",
    bypassPermissions: () => options.launch?.().claudeBypassPermissions === true,
  }));
  return {
    adapters: [adapter],
    bind: (core) => {
      adapter.onState = (satelliteId) => bot.subagents?.satelliteChanged?.(satelliteId); // R16: its badges drawn again
      adapter.onClosed = source.follow(adapter, core);
      adapter.bind(core);
      HOST_CORES.add(core);
    },
  };
}

/**
 * R12-wire: a satellite run is taken up again at load (`bind` → reattach), so its live record, not the view projected
 * before its core was up, says whether a restart left it interrupted (bot/restart.ts `restartedWorkers`).
 */
export function liveRecord(record: WorkerLedgerRecord, host: { core: { get(id: string): WorkerLedgerRecord | undefined } } | null): WorkerLedgerRecord {
  return record.adapter === SATELLITE_ADAPTER ? host?.core.get(record.id) ?? record : record;
}

/** What the adapter needs of its core once both exist (`bind`). */
export interface SatelliteCoreHost {
  all(): readonly Pick<WorkerLedgerRecord, "id" | "adapter" | "run" | "status" | "engineData">[];
  reattach(id: string): unknown;
  notifyOwner(id: string, args: Record<string, unknown>): unknown;
}

/** `engineData.satellite`: where the worker runs and its current run's key. */
export interface SatelliteRef {
  id: string;
  folder: string;
  place: string;
  /** The satellite's worker id (null until a start was answered or a status named it). */
  worker: string | null;
  /** The satellite answered for this run's key (start `created`, send `accepted`, status named it): an `unknown` later is an interruption. */
  created: boolean;
  /** The current run's key and run, written before any command for that run is sent. */
  key?: string;
  run?: number;
}

/** `engineData.satellite` as read from the ledger file: id, folder and place required; the rest falls back. */
const SatelliteRefFile = z.object({
  id: z.string(), folder: z.string(), place: z.string(), worker: z.string().nullable().catch(null), created: z.boolean().catch(false),
  key: z.string().optional().catch(undefined), run: z.number().int().optional().catch(undefined),
});

export function satelliteRefOf(record: Pick<WorkerLedgerRecord, "engineData">): SatelliteRef | null {
  const ref = SatelliteRefFile.safeParse(record.engineData.satellite);
  if (!ref.success) return null;
  const { key, run, ...rest } = ref.data;
  return { ...rest, ...(key !== undefined ? { key } : {}), ...(run !== undefined && Number.isSafeInteger(run) ? { run } : {}) };
}

/**
 * R16: a satellite worker's host badge (its row, its receipt step, its own view), or undefined for any other worker.
 * `state` is the satellite's now (the source's `state`, CS-02: read at each call); `offline` is shown only on a run under
 * way (an ended run's satellite being down now says nothing about that run), `gone` on any run of a removed satellite.
 */
export function satelliteHostOf(
  record: Pick<WorkerLedgerRecord, "adapter" | "engineData" | "status"> | undefined, state: (satelliteId: string) => SatelliteState,
): SatelliteHostView | undefined {
  if (record?.adapter !== SATELLITE_ADAPTER) return undefined;
  const ref = satelliteRefOf(record);
  if (!ref) return undefined;
  // Outside text (a satellite and folder name the user typed, a label the satellite offered): one clean line, capped.
  const place = oneLine(ref.place, PLACE_SHOWN) || oneLine(ref.id, PLACE_SHOWN);
  if (!place) return undefined;
  const now = state(ref.id);
  return { place, state: now === "gone" ? "gone" : now === "offline" && record.status === "running" ? "offline" : "live" };
}

/** The longest place a badge shows (contract `SatelliteHostView.place`). */
const PLACE_SHOWN = 200;

/** Params a remote worker never takes (design P: narrow peer role, no isolated git, no artifacts there). */
const NOT_WITH_HOST = ["isolated_git", "role", "subagent_type"] as const;
const given = (value: unknown) => value !== undefined && value !== null && value !== "" && value !== false;
/** Outside text as one clean line (a satellite's tool titles and errors), cut short. */
const oneLine = (text: string, max = 400) => text.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim().slice(0, max);

interface Attached {
  readonly key: string;
  readonly taskId: string;
  readonly satelliteId: string;
  readonly run: number;
  readonly handle: RunHandle;
  readonly words: string;
  /** What a start sends (read off the record when the run began). */
  readonly folder: string;
  readonly name: string;
  readonly engine: string;
  readonly model: string | null;
  worker: string | null;
  created: boolean;
  /** waiting: nothing sent yet (offline); sending: a command is under way; unsure: its answer was lost; started. */
  phase: "waiting" | "sending" | "unsure" | "started";
  /** `seq:body hash` of each entry applied to this run (entries sent again are taken once). */
  readonly seen: Set<string>;
  /** Counts the satellite's answers for this run: a status asked before a newer answer is stale for it. */
  heard: number;
}

const OUTCOME_END: Record<"done" | "failed" | "cancelled", RunEnd["how"]> = { done: "normal", failed: "error", cancelled: "cancelled" };

export class SatelliteWorkerAdapter implements WorkerAdapter {
  readonly kind = SATELLITE_ADAPTER;
  /** The satellite answers `busy` to a send while its worker is at work: words wait for the next run. */
  readonly steersRunning = false;
  readonly reattaches = true;
  // Listed as its engine's worker (`<engine>-worker`, the default): the projections and the registry know it.
  private core: SatelliteCoreHost | null = null;
  /** The run under way of each key this primary follows. */
  private readonly runs = new Map<string, Attached>();
  /** Keys being taken up again after a restart: their entries wait (the batch is rolled back and read again). */
  private readonly reattaching = new Set<string>();
  /** Stopped runs whose satellite has not answered the cancel yet (sent again on the next link), by key. */
  private readonly cancelOwed = new Map<string, { satelliteId: string; taskId: string }>();
  /** The reconcile pass under way per satellite, and whether another was asked meanwhile. */
  private readonly reconciling = new Map<string, Promise<void>>();
  private readonly reconcileAgain = new Set<string>();
  /** Each followed task's place name (kept on its ledger row with the worker id). */
  private readonly places = new Map<string, string>();

  /** `engine`: the default when app_handoff names none; its row of ENGINE_CAPABILITIES is read like any other's. */
  constructor(readonly engine: Engine, private readonly host: SatelliteWorkersHost) {}

  /**
   * The core exists: runs that were under way when the app went away are taken up again as the same runs, and the
   * cancels of stopped runs are owed to their satellites.
   */
  bind(core: SatelliteCoreHost): void {
    this.core = core;
    for (const record of core.all()) {
      if (record.adapter !== SATELLITE_ADAPTER) continue;
      const ref = satelliteRefOf(record);
      if (!ref?.key || ref.run !== record.run) continue;
      if (record.status === "stopped") { this.cancelOwed.set(ref.key, { satelliteId: ref.id, taskId: record.id }); continue; }
      if (record.status !== "interrupted") continue;
      this.reattaching.add(ref.key);
      try { core.reattach(record.id); } catch (error) { this.host.log(`satellite worker ${record.id}: not taken up again: ${(error as Error).message}`); }
      finally { this.reattaching.delete(ref.key); }
    }
  }

  prepare(request: HandoffRequest): { engine: Engine; engineData: Record<string, unknown> } {
    const args = request.args;
    // Only a head names a host: core.ts handoffNow refuses it before this (HEAD_HANDOFF, no plugin starter).
    for (const name of NOT_WITH_HOST) if (given(args[name])) throw new Error(`host does not go with ${name}. Nothing was started.`);
    if (!this.host.enabled()) throw new Error("Workers on other machines are turned off. Nothing was started.");
    const place = z.string().catch("").parse(args.host).trim();
    if (!place) throw new Error("host must be a place name such as \"<machine>/<folder>\". Nothing was started.");
    const found = this.host.place(place);
    if ("error" in found) throw new Error(`${found.error} Nothing was started.`);
    const setup = this.host.setupRefusal?.(found.satelliteId);
    if (setup) throw new Error(`${setup} Nothing was started.`);
    const engine = (request.engine ?? this.engine) as Engine;
    const caps = Object.hasOwn(ENGINE_CAPABILITIES, engine) ? ENGINE_CAPABILITIES[engine] : null;
    if (!caps?.appWorkers || !found.engines.includes(engine)) throw new Error(`${place} takes no ${String(engine)} workers. Nothing was started.`);
    const effort = z.string().nullable().catch(null).parse(args.effort ?? null);
    if (effort && !(caps.effortLevels as readonly string[]).includes(effort)) throw new Error(`Effort "${effort}" is not one of ${caps.effortLevels.join(", ")}. Nothing was started.`);
    const ref: SatelliteRef = { id: found.satelliteId, folder: found.folder, place, worker: null, created: false };
    return { engine, engineData: { satellite: ref } };
  }

  start(record: Readonly<WorkerLedgerRecord>, words: string, handle: RunHandle): void {
    const ref = satelliteRefOf(record);
    if (!ref) throw new Error("This worker has no satellite.");
    const { id: botId } = this.host.bot();
    const key = peerRunKey(this.host.serverId(), botId, record.id, record.run);
    const again = ref.key === key;
    if (record.run > 1 && !ref.worker && !again) throw new Error("This worker's satellite never named it: no follow-up can reach it.");
    const att: Attached = {
      key, taskId: record.id, satelliteId: ref.id, run: record.run, handle, words, folder: ref.folder, name: record.name, engine: record.engine,
      model: typeof record.engineData.model === "string" ? record.engineData.model : null,
      // `created` is this key's: a follow-up's key is new there until its send is accepted.
      worker: ref.worker, created: again && ref.created, phase: again ? "unsure" : "waiting", seen: new Set(), heard: 0,
    };
    this.runs.set(key, att);
    this.places.set(record.id, ref.place);
    // The ledger row holds this run's key before anything is sent (saved now: setEngineData writes the ledger).
    if (!again) handle.setEngineData({ satellite: { ...ref, key, run: record.run, created: false } satisfies SatelliteRef });
    if (again) { void this.reconcileKeys(ref.id, [key]); return; }
    void this.dispatch(att);
  }

  /** The checks that let a send go ahead, made right before it (CS-02). False: nothing is sent now. */
  private mayGo(att: Attached): boolean {
    const state = this.host.state(att.satelliteId);
    if (state === "gone") { this.end(att, { how: "error", finalText: null, error: GONE, detail: "gone" }); return false; }
    if (!this.host.enabled()) { this.end(att, { how: "error", finalText: null, error: "Workers on other machines were turned off before this run was sent.", detail: "switch" }); return false; }
    const setup = this.host.setupRefusal?.(att.satelliteId);
    if (setup) { this.end(att, { how: "error", finalText: null, error: oneLine(setup), detail: "setup" }); return false; }
    if (state !== "live") { att.phase = "waiting"; return false; }
    // A cancel of this worker not answered yet would stop the run this sends if it arrived late: it is answered first.
    if (this.cancelPending(att.taskId)) { att.phase = "waiting"; return false; }
    return true;
  }

  /** The start (or follow-up) of this run, checked against the peer contract here (a throw: nothing is sent). */
  private command(att: Attached): Command {
    if (att.run === 1 && !att.worker) {
      const bot = this.host.bot();
      return Command.parse({
        type: "peer.worker.start", key: att.key, folder: att.folder, engine: att.engine, bypassPermissions: this.host.bypassPermissions(),
        name: oneLine(att.name, 200) || "worker", instructions: this.words(att), botId: bot.id, bot: oneLine(bot.name, 200) || bot.id,
        task: att.taskId, run: att.run, ...(att.model ? { model: att.model } : {}),
      });
    }
    return Command.parse({ type: "peer.worker.send", key: att.key, worker: att.worker, run: att.run, message: this.words(att) });
  }

  /**
   * The brief or message, headed by the user's instructions for that satellite, read as it is sent. In the words, not a new
   * wire field: an already installed satellite (a strict schema) takes them without being set up again.
   */
  private words(att: Attached): string {
    const machine = this.host.machinePrompt?.(att.satelliteId);
    return machine ? `${machineInstructions(machine)}\n\n---\n\n${att.words}` : att.words;
  }

  /** Sends this run's start (or follow-up) once every check passes now; its answer settles the run's phase. */
  private async dispatch(att: Attached): Promise<void> {
    if (!this.mayGo(att)) return;
    // The satellite's worker core takes at most MAX_WORDS: a brief that fit here but not with its instructions heading it
    // is refused with the reason (there, a follow-up's refusal reads as "the worker has ended").
    const words = this.words(att);
    if (words !== att.words && words.length > MAX_WORDS) {
      const over = `Not sent: headed by that satellite's machine prompt, this is ${words.length - MAX_WORDS} characters over the ${MAX_WORDS} limit. Shorten it and send it again.`;
      this.end(att, { how: "error", finalText: null, detail: "too long", error: over });
      return;
    }
    att.phase = "sending";
    try {
      const cmd = this.command(att);
      if (cmd.type === "peer.worker.start") {
        const answer = await this.host.request(att.satelliteId, cmd, PeerStartResult);
        this.named(att, answer.worker);
      } else {
        const answer = await this.host.request(att.satelliteId, cmd, PeerSendResult);
        if (answer.state !== "accepted") {
          const error = answer.state === "busy" ? BUSY_THERE : "The worker on the satellite has ended.";
          this.end(att, { how: "error", finalText: null, error, detail: answer.state });
          return;
        }
        this.named(att, att.worker!);
      }
      if (this.runs.get(att.key) === att) att.phase = "started";
    } catch (error) {
      this.failed(att, error);
    }
  }

  /** The satellite named this run's worker: kept on the ledger row (an `unknown` later is an interruption). */
  private named(att: Attached, worker: string): void {
    att.heard += 1;
    att.worker = worker;
    if (att.created) return;
    att.created = true;
    const place = this.places.get(att.taskId) ?? att.folder;
    const ref: SatelliteRef = { id: att.satelliteId, folder: att.folder, place, worker, created: true, key: att.key, run: att.run };
    if (this.runs.get(att.key) === att) att.handle.setEngineData({ satellite: ref });
  }

  private failed(att: Attached, error: unknown): void {
    if (this.runs.get(att.key) !== att) return;
    const kind = (error as { kind?: unknown })?.kind;
    // Never sent: it goes when the link is back. Sent, answer lost: the outcome is unknown, the next link asks by key.
    if (kind === "offline") { att.phase = "waiting"; return; }
    if (kind === "lost" || kind === "timeout") { att.phase = "unsure"; return; }
    const code = (error as { code?: unknown })?.code;
    const message = oneLine(error instanceof Error ? error.message : String(error));
    this.end(att, { how: "error", finalText: null, error: `The satellite refused this run${typeof code === "string" ? ` (${oneLine(code, 64)})` : ""}: ${message}`, detail: "refused" });
    // An answer this primary cannot read came after the satellite acted on the command: the run there may be under way
    // although it ends here, so it is cancelled by key (owed until the satellite hears it), never left running unfollowed.
    if (kind === "invalid") void this.sendCancel(att.satelliteId, att.key, att.taskId);
  }

  private cancelPending(taskId: string): boolean {
    for (const owed of this.cancelOwed.values()) if (owed.taskId === taskId) return true;
    return false;
  }

  private async sendCancel(satelliteId: string, key: string, taskId: string): Promise<void> {
    this.cancelOwed.set(key, { satelliteId, taskId });
    if (this.host.state(satelliteId) !== "live") return;
    try {
      await this.host.request(satelliteId, Command.parse({ type: "peer.worker.cancel", key }), PeerCancelResult);
    } catch (error) {
      const kind = (error as { kind?: unknown })?.kind;
      this.host.log(`satellite ${satelliteId}: cancel not answered: ${oneLine((error as Error)?.message ?? String(error))}`);
      // Not answered (never sent, or its answer lost): it may still arrive, so it stays owed and is sent again first.
      if (kind === "offline" || kind === "lost" || kind === "timeout") return;
    }
    if (this.cancelOwed.get(key)?.taskId !== taskId) return;
    this.cancelOwed.delete(key);
    // Answered: a follow-up of this worker that waited for it goes now (every check made again there).
    if (this.cancelPending(taskId)) return;
    for (const att of [...this.runs.values()]) if (att.taskId === taskId && att.phase === "waiting") void this.dispatch(att);
  }

  private end(att: Attached, end: RunEnd): void {
    if (this.runs.get(att.key) !== att) return;
    this.runs.delete(att.key);
    att.handle.emit({ type: "end", end });
  }

  steer(): boolean { return false; }

  stop(record: Readonly<WorkerLedgerRecord>): { cleaned: boolean } {
    const ref = satelliteRefOf(record);
    const key = ref?.key && ref.run === record.run ? ref.key : null;
    if (!key || !ref) return { cleaned: true };
    // Recorded first, synchronously: every check before a send (mayGo, a status answer) reads `runs` again (CS-02).
    const att = this.runs.get(key);
    this.runs.delete(key);
    // Nothing was ever sent for it: nothing to cancel there, and nothing will be sent. Else the satellite hears it by
    // key (its tombstone holds even before it learned the worker); one it cannot hear now is sent on the next link.
    if (att?.phase === "waiting") return { cleaned: true };
    void this.sendCancel(ref.id, key, record.id);
    return { cleaned: true };
  }

  answer(): void { /* phase 1: satellite workers ask no approvals of the primary */ }
  recover(): RecoverResult { return { state: "clean" }; }
  slotFree(): boolean { return true; }
  runtime(): { reasoningEffort: string | null; model?: string | null } { return { reasoningEffort: null }; }
  /** Told once the adapter closed (its core closed): the routing stops handing it entries (R12-wire). */
  onClosed: (() => void) | null = null;
  async close(): Promise<void> {
    this.runs.clear();
    const closed = this.onClosed;
    this.onClosed = null;
    closed?.();
  }

  /**
   * The satellite's `peer:` entries (R09 `PeerEntrySink.apply`, inside the transaction that moves the cursor; a throw
   * rolls it back and the batch is read again). Only the satellite a run was sent to speaks for it.
   */
  apply(satelliteId: string, entries: readonly { kind: string; body: Record<string, unknown>; seq?: number }[]): void {
    for (const entry of entries) {
      if (!entry.kind.startsWith("peer.")) continue;
      const key = typeof entry.body.key === "string" ? entry.body.key : "";
      if (this.reattaching.has(key)) throw new Error("A run is being taken up again; its entries are read again after.");
      const att = this.runs.get(key);
      if (!att || att.satelliteId !== satelliteId || entry.body.run !== att.run) continue;
      if (att.worker && entry.body.worker !== att.worker) continue;
      // Sent again (a rotate re-sends acked entries with their seq): taken once per run. Marked only once applied.
      const seen = Number.isSafeInteger(entry.seq) ? `${entry.seq}:${createHash("sha256").update(JSON.stringify(entry.body)).digest("hex")}` : null;
      if (seen && att.seen.has(seen)) continue;
      if (seen) att.seen.add(seen);
      switch (entry.kind) {
        case "peer.event": {
          const body = PeerEventBody.safeParse(entry.body);
          const event = body.success ? toWorkerEvent(body.data.event) : null;
          if (event) att.handle.emit(event);
          break;
        }
        case "peer.report": {
          const body = PeerReportBody.safeParse(entry.body);
          if (!body.success) break;
          const { outcome, text } = body.data;
          this.end(att, { how: OUTCOME_END[outcome], finalText: text, error: outcome === "done" ? null : (text || null), detail: `satellite ${outcome}` });
          break;
        }
        case "peer.interrupted": {
          if (!PeerInterruptedBody.safeParse(entry.body).success) break;
          this.end(att, { how: "exited", finalText: null, error: INTERRUPTED_THERE, detail: "interrupted" });
          break;
        }
        case "peer.note": {
          const body = PeerNoteBody.safeParse(entry.body);
          if (!body.success) break;
          // Its files are paths on the satellite, not on this machine: named in the text with the place they are on, never
          // handed on as files (the owner and the chat would take them for local ones). Listed first: a long message is cut.
          const files = body.data.files.slice(0, NOTE_FILES_SHOWN).map((file) => oneLine(file, 1_000));
          const more = body.data.files.length > files.length ? ` (and ${body.data.files.length - files.length} more)` : "";
          const where = oneLine(this.places.get(att.taskId) ?? att.folder, 200);
          const named = files.length ? `Files on ${where} (paths on that machine, not this one): ${files.join(", ")}${more}\n` : "";
          try { this.core?.notifyOwner(att.taskId, { kind: body.data.kind, message: `${named}${body.data.message}`, files: [] }); }
          catch (error) { this.host.log(`satellite worker ${att.taskId}: note not delivered: ${oneLine((error as Error).message)}`); }
          break;
        }
      }
    }
  }

  /**
   * A session was welcomed (or the stream reset): the satellite's runs are checked by key (R09 `reconcile`). Coalesced
   * per satellite: while one pass is under way, any number of further calls (a satellite sending resets over and over)
   * make at most one more pass after it, so the status requests are bounded by the round trips.
   */
  reconcile(satelliteId: string): Promise<void> {
    const running = this.reconciling.get(satelliteId);
    if (running) { this.reconcileAgain.add(satelliteId); return running; }
    const pass = (async () => {
      do { this.reconcileAgain.delete(satelliteId); await this.reconcileOnce(satelliteId); } while (this.reconcileAgain.has(satelliteId));
    })().finally(() => this.reconciling.delete(satelliteId));
    this.reconciling.set(satelliteId, pass);
    return pass;
  }

  private reconcileOnce(satelliteId: string): Promise<void> {
    const keys = [...this.runs.values()].filter((att) => att.satelliteId === satelliteId).map((att) => att.key);
    const owed = [...this.cancelOwed].filter(([, owed]) => owed.satelliteId === satelliteId);
    for (const [key, { taskId }] of owed) void this.sendCancel(satelliteId, key, taskId);
    return this.reconcileKeys(satelliteId, keys);
  }

  private async reconcileKeys(satelliteId: string, keys: readonly string[]): Promise<void> {
    if (!keys.length || this.host.state(satelliteId) !== "live") return;
    for (let at = 0; at < keys.length; at += PEER_STATUS_MAX) {
      // What each run had heard when asked: an answer that came during the await (a start or send) is newer than this status.
      const asked = new Map(keys.slice(at, at + PEER_STATUS_MAX).map((key) => [key, this.runs.get(key)?.heard]));
      let answer: PeerStatusResult;
      try {
        const status = Command.parse({ type: "peer.worker.status", keys: keys.slice(at, at + PEER_STATUS_MAX) });
        answer = await this.host.request(satelliteId, status, PeerStatusResult);
      } catch (error) {
        this.host.log(`satellite ${satelliteId}: status not read: ${oneLine((error as Error)?.message ?? String(error))}`);
        return;
      }
      for (const item of answer.items) {
        // Read again after the await: a run cancelled meanwhile left `runs` (stop) and is never sent (CS-02).
        const att = this.runs.get(item.key);
        if (!att || att.satelliteId !== satelliteId || asked.get(item.key) !== att.heard) continue;
        if (item.state !== "unknown") { this.named(att, item.worker); att.phase = "started"; continue; }
        // Once created there, `unknown` means the satellite lost it: an interruption, never a new start.
        if (att.created) { this.end(att, { how: "exited", finalText: null, error: LOST_THERE, detail: "unknown" }); continue; }
        if (att.phase !== "sending") void this.dispatch(att);
      }
    }
  }

  /** R16: told when a satellite's state may have changed; the bot draws its rows of that satellite again. */
  onState: ((satelliteId: string) => void) | null = null;
  stateChanged(satelliteId: string): void { this.onState?.(satelliteId); }

  /** The satellite was removed from the registry: its runs end `gone`, each with a report. */
  gone(satelliteId: string): void {
    for (const att of [...this.runs.values()]) if (att.satelliteId === satelliteId) this.end(att, { how: "error", finalText: null, error: GONE, detail: "gone" });
    for (const [key, owed] of [...this.cancelOwed]) if (owed.satelliteId === satelliteId) this.cancelOwed.delete(key);
  }
}

/** At most this many of a satellite note's file paths are named in its text. */
const NOTE_FILES_SHOWN = 20;
const BUSY_THERE = "busy: the worker on the satellite is still at work, or its last run's processes are not confirmed gone yet; nothing was started there. Send the message again later.";
const GONE = "gone: this worker's satellite was removed from this app, so its run there is no longer followed.";
const INTERRUPTED_THERE = "interrupted: the satellite's botlingd restarted while this run was under way; nothing was run again. Send a message to go on.";
const LOST_THERE = "interrupted: the satellite no longer knows this run (its record there is gone); it was not started again.";

/** The worker events a satellite may send (text and tools); anything else (process, permission, session, usage) is dropped. */
function toWorkerEvent(event: Record<string, unknown>): WorkerEvent | null {
  const str = (value: unknown): value is string => typeof value === "string";
  // Written in its smallest form there (R11 entry-body.ts): its text is shown as left out (CS-14), its tool is not.
  if (str(event.leftOut)) return event.type === "textDelta" || event.type === "textWhole" ? { type: "textDelta", text: `\n${oneLine(event.leftOut)}\n` } : null;
  const parsed = SatelliteEvent.safeParse(event);
  if (!parsed.success) return null;
  const known = parsed.data;
  if (known.type === "toolUse") return { ...known, tool: oneLine(known.tool, 64), title: oneLine(known.title), input: {} };
  return known;
}

/** The fields of each event kind a satellite may send (others dropped by the parse). */
const SatelliteEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("textDelta"), text: z.string() }),
  z.object({ type: z.literal("textWhole"), text: z.string(), phase: z.enum(["commentary", "final"]).nullable() }),
  z.object({ type: z.literal("textBreak") }),
  z.object({ type: z.literal("toolUse"), id: z.string(), tool: z.string(), title: z.string(), detail: z.string() }),
  z.object({ type: z.literal("toolResult"), id: z.string(), output: z.string(), failed: z.boolean() }),
]);

/**
 * R13: app_list_models' `places` for this bot's head, or undefined (no `places` key) when it may not name a `host`
 * (`satelliteHandoffOn`). Read at the call, never cached: the same live source `place()` reads.
 */
export function satellitePlaces(
  coordinator: Engine, options: { satelliteWorkers?: SatelliteWorkersSource; satellitesEnabled?(): boolean },
): SatellitePlaceView[] | undefined {
  if (!satelliteHandoffOn(coordinator, options)) return undefined;
  return (options.satelliteWorkers?.places?.() ?? []).slice(0, PLACES_MAX);
}

/** R12-wire: what bot/workers.ts takes from here (one name on its import line). */
export const Satellites = {
  adapterFor: satelliteAdapterFor, live: liveRecord, handoffOn: satelliteHandoffOn, takesHost: satelliteCoreTakesHost, places: satellitePlaces,
  hostOf: satelliteHostOf, refOf: satelliteRefOf,
} as const;
