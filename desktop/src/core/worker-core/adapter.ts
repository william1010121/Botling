// What an engine keeps (shared-core spec 4.1): its processes and protocol. Everything about a worker's state, text,
// end, report and approvals table is the core's; an adapter only starts, steers, stops and answers, and translates its
// engine's output into `WorkerEvent`s on the run's handle.
import type { Engine } from "../heads";
import type { RunHandle, WorkerAdapterKind } from "./events";
import type { WorkerLedgerRecord } from "./ledger";

/** Local route metadata, consumed when the destination resolves the actual handoff model. */
export const ROUTE_MODEL_EFFORT = Symbol("route model effort");
/**
 * Set (true) only by a head's own app tool dispatch (claude-workers.ts `tool`): a symbol, so no JSON argument from a
 * model, a worker or a plugin can carry it. `host` (a worker on another machine, R12) is refused without it: only a
 * head may start a remote worker (no chaining).
 */
export const HEAD_HANDOFF = Symbol("head handoff");

/** Whether app_handoff names a `host` (`""` and null are models' "none"). */
export function namesHost(args: Readonly<Record<string, unknown>>): boolean {
  return Object.hasOwn(args, "host") && args.host !== undefined && args.host !== null && args.host !== "";
}
/**
 * R13: a satellite worker's receipt names its place (`<machine>/<folder>`), as its `<app_task_result host="…">` will.
 * Review R13: the place is the model's own words (R12 keeps `host` trimmed, and `place()` trims each part), so the receipt
 * names it as `<machine>/<folder>` again: each part trimmed, one clean line (control characters to spaces), at most 200.
 */
export function receiptHost(kind: string, engineData: Readonly<Record<string, unknown>>): { host?: string } {
  const placed = kind === "satellite-peer" ? (engineData.satellite as { place?: unknown } | undefined)?.place : undefined;
  if (typeof placed !== "string") return {};
  const at = placed.indexOf("/");
  const named = at > 0 ? `${placed.slice(0, at).trim()}/${placed.slice(at + 1).trim()}` : placed.trim();
  const host = named.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim().slice(0, 200);
  return host ? { host } : {};
}
export type AdvertisedModel = (id: string) => boolean;
type ModelIdentity = { model: string } | { error: string };

export function resolveHandoffModel(args: HandoffArgs, raw: string, resolve: (raw: string) => ModelIdentity) {
  const selected = resolve(raw);
  if ("error" in selected) return selected;
  let effort = args.effort;
  const route = args[ROUTE_MODEL_EFFORT];
  if (effort == null && route) {
    const configured = resolve(route.model);
    if ("model" in configured && configured.model === selected.model) effort = route.effort;
  }
  return { model: selected.model, effort };
}

/**
 * The union of the three coordinators' app_handoff arguments (app-tools/registry.ts): the
 * schemas stay as they are, the core accepts any of their names.
 */
export interface HandoffArgs {
  /** The task (`prompt` and `task` are the Agent tool's and models' own names for it). */
  instructions?: unknown; prompt?: unknown; task?: unknown;
  /** A short name (`description`: the Agent tool's). */
  name?: unknown; description?: unknown;
  /** The job it is for (app_handoff's `group`): workers of one job are listed as one. */
  group?: unknown;
  subagent_type?: unknown;
  model?: unknown;
  /** Its thinking effort (Claude's app_handoff; an engine that takes none ignores it). */
  effort?: unknown;
  engine?: unknown;
  [ROUTE_MODEL_EFFORT]?: { model: string; effort: string };
  [HEAD_HANDOFF]?: true;
  [key: string]: unknown;
}

/** What the core read from HandoffArgs, for `prepare`. */
export interface HandoffRequest {
  instructions: string; name: string; type: string | null; model: string | null; engine: string | null; args: HandoffArgs;
  /** The host matched this exact model against the destination runtime's catalog for this coordinator. */
  advertisedModel?: boolean;
  /** For a routed comparison, check both IDs with this handoff's destination and caller. */
  isAdvertisedModel?: AdvertisedModel;
}

/** Whether an interrupted worker's old processes / turns are gone. "blocked" keeps follow-ups refused, with the reason. */
export type RecoverResult = { state: "clean" } | { state: "blocked"; reason: string };

export interface WorkerAdapter {
  readonly kind: WorkerAdapterKind;
  readonly engine: Engine;
  /** Whether a running worker takes words into its run (Claude stdin, Codex turn/steer); false: only between runs (ACP). */
  readonly steersRunning: boolean;
  /** The subagent type its workers are listed with (default `<engine>-worker`; the component editor: its own). */
  readonly subagentType?: string;
  /** Provider model identity at handoff. Providers without alternate names use the requested ID verbatim. */
  resolveModel?(args: HandoffArgs, id: string, advertised: AdvertisedModel): ReturnType<typeof resolveHandoffModel>;
  /**
   * A handoff's engine-specific checks (agent definition, model name), before anything is recorded or emitted.
   * Throws the refusal (nothing started). Returns the new worker's initial engineData, and its engine when it is not
   * the adapter's own (an Antigravity coordinator's Codex worker runs over ACP too).
   */
  prepare?(request: HandoffRequest): { engine?: Engine; engineData?: Record<string, unknown> } | void;
  /**
   * Start run `run.run` with these words (spawn, resume, or reuse a kept-alive process). Errors throw (nothing
   * started: a handoff is refused, a follow-up answered with the error). Events it emits before it returns are held
   * and follow the run's opening items. A failure after it started is an `end` (how "error" or "exited").
   */
  start(record: Readonly<WorkerLedgerRecord>, words: string, run: RunHandle): void | Promise<void>;
  /** Words into the run under way. false: it cannot take them now (the core answers busy). */
  steer?(record: Readonly<WorkerLedgerRecord>, words: string): boolean;
  /**
   * End the run's turn/process. Must NOT emit `end` (the core already decided "stopped"). Also called for a worker not
   * at work (a cancel): end anything it keeps alive. Until it answers, the worker is cleaning up (no next run starts); an
   * adapter that is done at once (a turn interrupt, a transport with its own barrier) answers synchronously.
   */
  stop(record: Readonly<WorkerLedgerRecord>): { cleaned: boolean } | Promise<{ cleaned: boolean }>;
  /** An approval's answer (nativeId = the engine's own request id). */
  answer(record: Readonly<WorkerLedgerRecord>, nativeId: string, allow: boolean, input: Record<string, unknown>, message?: string): void;
  /** After an interruption: are its old processes / turns gone? */
  recover(record: Readonly<WorkerLedgerRecord>): RecoverResult | Promise<RecoverResult>;
  /**
   * After a run's `end`, before its report goes out: end the run's processes if the engine does (Antigravity). While it
   * runs the record has cleanup "pending" (still at work for idle checks); not cleaned: cleanup "failed".
   */
  cleanup?(record: Readonly<WorkerLedgerRecord>): Promise<{ cleaned: boolean }>;
  /** Whether starting a run of this worker takes one of `maxRunning`'s slots (default true; Claude: not into a kept-alive process). */
  needsSlot?(record: Readonly<WorkerLedgerRecord>): boolean;
  /** Whether `maxRunning` does not apply to this worker at all: its run never waits for a slot and is not counted against the limit (Claude: a card's worker). Default false. */
  slotFree?(record: Readonly<WorkerLedgerRecord>): boolean;
  /** The runtime a run's opening items show (`subagentRuntime`). */
  runtime?(record: Readonly<WorkerLedgerRecord>): { reasoningEffort: string | null; model?: string | null };
  /** What a run under way needs to go on after an explicit restart (kept in its engineData before it is interrupted). */
  restartData?(record: Readonly<WorkerLedgerRecord>): Record<string, unknown>;
  /**
   * A run an explicit restart cut goes on in its saved conversation from a new process, whatever it was doing
   * (`WorkerCore.resumeInterrupted`); its `end` says `unopened` when that conversation could not be opened.
   */
  readonly resumesAfterRestart?: boolean;
  /**
   * Its runs go on without this app (a satellite's worker): one found interrupted at load is taken up again as the
   * same run (`WorkerCore.reattach`), never started anew.
   */
  readonly reattaches?: boolean;
  /** End every process (app quitting). */
  close(): Promise<void>;
}

/**
 * R12: a `host` names a satellite's folder, so the route goes to its own adapter (its other limits: refuseHostHandoff,
 * prepare); a member without one refuses it. Otherwise the arguments without `host`.
 */
export function routeHost(adapters: readonly WorkerAdapter[], args: HandoffArgs): { route: HostRoute } | { args: HandoffArgs } {
  if (namesHost(args)) {
    const remote = adapters.find((candidate) => candidate.kind === "satellite-peer");
    if (!remote) throw new Error("host is not available here: no other machine takes workers from this bot. Nothing was started.");
    return { route: { kind: remote.kind, configured: false, alternateDefaults: undefined, args: { ...args } } };
  }
  if (!Object.hasOwn(args, "host")) return { args };
  const rest = { ...args };
  delete rest.host;
  return { args: rest };
}
interface HostRoute { kind: WorkerAdapterKind; configured: boolean; alternateDefaults: undefined; args: HandoffArgs }

/**
 * R12 (design P, no chaining): only a head's own app_handoff may name a `host`, and a remote worker needs one. Checked
 * before anything is recorded; the HEAD_HANDOFF symbol cannot come from JSON (a worker's or a plugin's arguments).
 */
export function refuseHostHandoff(kind: WorkerAdapterKind, args: HandoffArgs, startedBy: unknown): void {
  if (namesHost(args) !== (kind === "satellite-peer")) throw new Error("host names another machine's folder and only goes with a worker started there. Nothing was started.");
  if (kind === "satellite-peer" && (startedBy || args[HEAD_HANDOFF] !== true)) throw new Error("Only a head may start a worker on another machine (host). Nothing was started.");
}
