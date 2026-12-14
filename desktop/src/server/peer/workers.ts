// Satellite workers (design P, docs/remote-server-ssh.md "`peer` requests", "Idempotent start keys" and "The `peer:`
// stream", cards R10 and R11): the satellite's `peer.worker.start`, `send`, `cancel` and `status`, and the worker life
// cycle on the `peer:` stream (stream.ts).
//
// R11, the life cycle (each rule has a test in test/unit/peer-stream.test.ts):
//   - every run has a key (`start`'s, each `send`'s) and a `peer_runs` row written where it is admitted; a known key
//     starts nothing again (CS-11); a cancel by key stops the worker once, also before the primary knew the worker id;
//     a cancel of a key not known yet is kept, and the start that comes later is refused;
//   - the run's events go to the stream in their normalized `WorkerEvent` form (`tapped`), its end as one
//     `peer.report` (or `peer.interrupted`) written in the transaction that settles the run: once;
//   - at botlingd's start (`open`) every run still under way becomes `interrupted` (one entry each), nothing is run
//     again, and the cores are opened again from their ledgers;
//   - while the unacked entries fill the stream's cap, new starts and sends are refused (in their admitting transaction).
//
// A start goes through these steps, in this order:
//
//   1. engine / model / effort against the satellite's own catalog (an engine it has no worker adapter for, or one not
//      found here, is refused; phase 1 runs Claude workers only);
//   2. admissions one key at a time: a start whose key is still being admitted waits for that admission, then looks
//      the key up itself (so a resend that overtakes the first start finds its worker: `created: false`);
//   3. one server.db transaction: the key is looked up (known → its worker, `created: false`, nothing started), the
//      folder is checked (`checkFolder`: the id is in satellite.json read now, its real path is the configured path,
//      it is a folder, not the data folder or ~/.ssh, nor inside or around them) and the `key → worker` row is written;
//   4. the worker is started through `WorkerCore.handoff` of the key's owner. The adapter's working folder is checked
//      again where the engine process is spawned (`cwd()` → `recheckFolder`: same config entry, same real path, same
//      dev:ino), after every await (CS-02). A refusal there removes the row again: nothing was started.
//
// The satellite has no bots, chats or heads. The owner of these workers is `SatelliteOwner`: one per primary bot id
// (the key's bot), holding one `WorkerCore` per (allowed folder as checked, permission setting). It is a worker host
// only: no coordinator turn, no head; reports and notes go to the `peer:` stream (R11).
//
// The satellite inventory: a satellite worker gets `app_notify_owner` only. No `host` (no chaining to another machine),
// no `app_browser_*` (the browser is on the Mac), no Note tools (the Note is on the primary), no tab tools, no
// `app_handoff` (no worker has one). Its prompt names no tool it lacks (CS-18, test/unit/peer-workers.test.ts).
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { z } from "zod";
import { isClaudeModel } from "../../contract/claude-model";
import {
  ContractError, PEER_ENTRY_BYTES, PEER_STATUS_MAX, type PeerCancelResult, type PeerCapabilities, type PeerSendResult, type PeerStartResult, type PeerStatusResult,
} from "../../contract";
import { claudeEffort, ClaudeWorkerAdapter, CLAUDE_WORKER_TOOLS, type ClaudeAdapterOptions, type ClaudeWorkerHead } from "../../core/agent/claude-workers";
import { ClaudeHead, type AppToolSpec, type HeadConfig, type HeadHandlers } from "../../core/agent/head";
import { resolveExecutable } from "../../core/process/executable";
import { WorkerCore, WorkerLedger, type RunHandle, type WorkerAdapter, type WorkerEvent, type WorkerLedgerRecord, type WorkerNote } from "../../core/worker-core";
import type { Db } from "../store";
import type { SatelliteConfig } from "./config";
import { peerCleanLine } from "./clean-line";
import type { PeerCommandOf, PeerHandlerTable } from "./dispatch";
import { PeerStream, type PeerEntryItem } from "./stream";

type StartCommand = PeerCommandOf<"peer.worker.start">;
type StatusCommand = PeerCommandOf<"peer.worker.status">;
type SendCommand = PeerCommandOf<"peer.worker.send">;
type CancelCommand = PeerCommandOf<"peer.worker.cancel">;
type EngineRow = PeerCapabilities["engines"][number];

/** The app tools a satellite worker gets: `app_notify_owner` only (see the file comment). */
export const SATELLITE_WORKER_TOOL_NAMES: readonly string[] = ["app_notify_owner"];
export const SATELLITE_WORKER_TOOLS: AppToolSpec[] = CLAUDE_WORKER_TOOLS.filter((tool) => SATELLITE_WORKER_TOOL_NAMES.includes(tool.name));

/** The engines a satellite has a worker adapter for in phase 1. */
const ADAPTED_ENGINES = new Set<string>(["claude"]);

/** One allowed folder as `checkFolder` found it: the configured real path and the folder's identity then (decimal, bigint stat). */
export interface CheckedFolder {
  readonly id: string;
  readonly path: string;
  readonly dev: string;
  readonly ino: string;
}

const refuse = (message: string): ContractError => new ContractError("forbidden", message);

/** Whether `inner` is `outer` or lies inside it (both real, absolute paths). */
function within(inner: string, outer: string): boolean {
  return inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : `${outer}${sep}`);
}

/** A path's real path, or null when it (or its nearest existing ancestor) cannot be resolved. */
function realOrNull(path: string): string | null {
  try { return realpathSync.native(path); } catch { return null; }
}

/**
 * `path`'s real path through its nearest existing ancestor (a guarded folder that does not exist yet, e.g. no
 * `~/.ssh`, under a symlinked home still compares by real path, checklist 1 / L-001).
 */
function realNearest(path: string): string {
  const rest: string[] = [];
  for (let at = path; ; at = dirname(at)) {
    const real = realOrNull(at);
    if (real !== null) return join(real, ...rest.reverse());
    if (dirname(at) === at) return path;
    rest.push(basename(at));
  }
}

/**
 * Folder `id` as this satellite allows it now: listed in `config` (read now), its real path exactly the configured one
 * (a symlink anywhere on the way, or a folder moved and replaced by a link, resolves elsewhere and is refused), a
 * folder, the one setup recorded (its `root` dev:ino, when satellite.json has it), and neither the data folder or `~/.ssh` nor inside or around one of them. Throws the refusal (fail closed).
 */
export function checkFolder(config: SatelliteConfig | null, id: string, guarded: readonly string[]): CheckedFolder {
  if (!config) throw refuse("this satellite has no valid satellite.json; it starts no worker");
  const folder = config.folders.find((entry) => entry.id === id);
  if (!folder) throw refuse(`"${id}" is not one of this satellite's allowed folders`);
  const real = realOrNull(folder.path);
  if (real === null) throw refuse(`the allowed folder "${id}" is not there`);
  if (real !== folder.path) throw refuse(`the allowed folder "${id}" leads elsewhere (a symbolic link on its path); run setup again`);
  let stat;
  try { stat = lstatSync(real, { bigint: true }); } catch { throw refuse(`the allowed folder "${id}" is not there`); }
  if (!stat.isDirectory()) throw refuse(`the allowed folder "${id}" is not a folder`);
  const dev = String(stat.dev);
  const ino = String(stat.ino);
  // The root identity setup recorded (R17 `root`), when there: a folder replaced since setup is refused.
  if (folder.root && (folder.root.dev !== dev || folder.root.ino !== ino)) throw refuse(`the allowed folder "${id}" is not the folder setup recorded; run setup again`);
  for (const path of guarded) {
    const guard = realNearest(path);
    if (within(real, guard) || within(guard, real)) throw refuse(`the allowed folder "${id}" holds or lies in this satellite's own data or ~/.ssh`);
  }
  return { id: folder.id, path: real, dev, ino };
}

/**
 * The same folder again, where the engine process is spawned (after every await, CS-02): still listed in `config` read
 * now, still resolving to its configured path, still the same folder (dev:ino; a directory has one path, so another
 * configured path for the id is another dev:ino). Throws the refusal.
 */
export function recheckFolder(config: SatelliteConfig | null, checked: CheckedFolder, guarded: readonly string[]): string {
  const now = checkFolder(config, checked.id, guarded);
  if (now.dev !== checked.dev || now.ino !== checked.ino) throw refuse(`the allowed folder "${checked.id}" was replaced since the start was admitted`);
  return now.path;
}

// ---------------------------------------------------------------------------------------------
// The key tables (server.db `peer_workers`, migration v20; `peer_runs`, `peer_cancels`, migration v22)

interface KeyRow { key: string; worker: string; owner: string; folder: string; task: string; run: number; bypass: number; admittedAt: number }

function keyRow(tx: Db, key: string): KeyRow | null {
  const row = tx.prepare("SELECT key, worker, owner, folder, task, run, bypass, admittedAt FROM peer_workers WHERE key = ?").get(key);
  if (!row) return null;
  return {
    key: String(row.key), worker: String(row.worker), owner: String(row.owner), folder: String(row.folder), task: String(row.task),
    run: Number(row.run), bypass: Number(row.bypass), admittedAt: Number(row.admittedAt),
  };
}

/** One run as the satellite settles it: its key, worker, the primary's run number and whose stream it goes to. */
interface RunRef { key: string; worker: string; run: number; primaryId: string }
interface RunRow extends RunRef { owner: string; coreRun: number | null; kind: "start" | "send"; state: "running" | "ended" | "interrupted"; outcome: string | null }

function runRow(tx: Db, key: string): RunRow | null {
  const row = tx.prepare("SELECT key, worker, owner, primaryId, run, coreRun, kind, state, outcome FROM peer_runs WHERE key = ?").get(key);
  if (!row) return null;
  return { ...(row as unknown as RunRow), run: Number(row.run), coreRun: row.coreRun === null ? null : Number(row.coreRun) };
}

function insertRun(tx: Db, ref: RunRef, owner: string, kind: "start" | "send", now: number): void {
  tx.prepare("INSERT INTO peer_runs (key, worker, owner, primaryId, run, coreRun, kind, state, outcome, admittedAt) VALUES (?, ?, ?, ?, ?, NULL, ?, 'running', NULL, ?)")
    .run(ref.key, ref.worker, owner, ref.primaryId, ref.run, kind, now);
}

/** What a core is made from: written beside its ledger, so the core is opened again when botlingd starts. */
const CoreFile = z.strictObject({
  botId: z.string().min(1).max(200), name: z.string().max(200), engine: z.string().min(1).max(32), bypass: z.boolean(),
  folder: z.strictObject({ id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), path: z.string().min(1).max(4_096), dev: z.string().regex(/^\d{1,40}$/), ino: z.string().regex(/^\d{1,40}$/) }),
});
type CoreFile = z.infer<typeof CoreFile>;

// ---------------------------------------------------------------------------------------------
// What goes on the `peer:` stream: worker events, cut to fit one entry

/** Room for an entry's own fields around its body (stream, logId, seq, hlc, kind, hash, key, worker, run). */
const ENTRY_HEADER_BYTES = 2 * 1024;
const BODY_BYTES = PEER_ENTRY_BYTES - ENTRY_HEADER_BYTES;
/** Joined text deltas go out as one `textDelta` entry at the next other event, or once they reach this many characters. */
const DELTA_FLUSH_CHARS = 32 * 1024;
const CUT_MARK = "\n…[cut on the satellite: the text was longer than one peer entry]";

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

/** `text` cut so its JSON text is at most `budget` bytes (the cut is marked). */
export function cutText(text: string, budget: number): string {
  if (jsonBytes(text) <= budget) return text;
  let keep = Math.max(0, Math.floor(text.length * (budget / jsonBytes(text))) - CUT_MARK.length - 8);
  let cut = `${text.slice(0, keep)}${CUT_MARK}`;
  while (jsonBytes(cut) > budget && keep > 0) {
    keep = Math.floor(keep * 0.9);
    cut = `${text.slice(0, keep)}${CUT_MARK}`;
  }
  return cut;
}

/** A JSON copy of `value` whose longest strings are cut until it fits `budget` bytes. */
export function fitBody<T>(value: T, budget = BODY_BYTES): T {
  let copy = JSON.parse(JSON.stringify(value)) as T;
  for (let round = 0; round < 32 && jsonBytes(copy) > budget; round++) {
    let longest: { holder: Record<string, unknown> | unknown[]; key: string | number; length: number } | null = null;
    const visit = (holder: Record<string, unknown> | unknown[]): void => {
      for (const [key, item] of Object.entries(holder)) {
        if (typeof item === "string") { if (!longest || item.length > longest.length) longest = { holder, key: Array.isArray(holder) ? Number(key) : key, length: item.length }; }
        else if (item && typeof item === "object") visit(item as Record<string, unknown>);
      }
    };
    visit(copy as unknown as Record<string, unknown>);
    if (!longest) break;
    const found = longest as { holder: Record<string, unknown>; key: string; length: number };
    const text = found.holder[found.key] as string;
    const over = jsonBytes(copy) - budget;
    found.holder[found.key] = cutText(text, Math.max(64, jsonBytes(text) - over - 64));
  }
  if (jsonBytes(copy) > budget) copy = { type: (value as { type?: unknown }).type ?? "unknown", cut: true } as unknown as T;
  return copy;
}

/** The outcome a run's report status is on the wire; `interrupted` goes as `peer.interrupted` instead. */
function outcomeOf(status: string): "done" | "failed" | "cancelled" | "interrupted" {
  if (status === "done") return "done";
  if (status === "stopped") return "cancelled";
  if (status === "interrupted") return "interrupted";
  return "failed";
}

// ---------------------------------------------------------------------------------------------
// The satellite-side owner: one per primary bot id

/** What makes the worker cores of a satellite (tests give a fake adapter; the real one runs `claude`). */
export interface SatelliteCoreFactory {
  /** A worker adapter for `engine` working in the folder `cwd()` gives (checked again on every call). */
  adapter(engine: string, options: SatelliteAdapterOptions): WorkerAdapter;
}

/** What a satellite adapter is given: the checked folder, the worker inventory and the owner's settings. */
export interface SatelliteAdapterOptions {
  /** The working folder, checked again at each call (`recheckFolder`); throws when it is no longer the admitted one. */
  cwd(): string;
  /** The primary bot's display name, one clean line (the worker's `<bot>` section). */
  coordinatorName(): string;
  /** The bot's worker permission setting, from `start`. */
  bypassPermissions: boolean;
  /** The satellite worker inventory (`SATELLITE_WORKER_TOOLS`). */
  workerTools(): AppToolSpec[];
  /** app_notify_owner from a run (the owner's core). */
  notify(id: string, args: Record<string, unknown>): unknown;
}

/** The workers of one primary bot on this satellite. */
export class SatelliteOwner {
  /** The bot's display name as the latest start gave it (one clean line). */
  name: string;
  readonly cores = new Map<string, WorkerCore>();
  /** The worker id the next `handoff` of a core records (`newId`): set and taken in the same synchronous call. */
  nextId: string | null = null;

  constructor(readonly botId: string, name: string, readonly home: string) { this.name = name; }
}

export interface SatelliteWorkersHost {
  /** The satellite's data folder (the owners' ledgers live under `peer-workers/`). */
  dataDir: string;
  /** Runs `command` in one server.db write transaction. */
  submit<T>(command: (tx: Db) => T): Promise<T>;
  /** The engines found here, in the service's environment (`welcome.peer.capabilities.engines`). */
  engines(): EngineRow[];
  cores: SatelliteCoreFactory;
  /** Real paths no allowed folder may be, hold or lie in (default: the data folder and ~/.ssh). */
  guarded?(): readonly string[];
  log(line: string): void;
  now?(): number;
  /** The `peer:` stream the runs' entries go to (default: one over `submit`). */
  stream?: PeerStream;
}

/** sha256 hex of `text`, cut to `length` (a path part made from an outside id: never the id itself). */
function hashPart(text: string, length: number): string {
  return createHash("sha256").update(text).digest("hex").slice(0, length);
}

/** One write for the `peer:` stream, in order: an entry, or a run's last entry with the settling of the run. */
interface StreamWrite { primaryId: string; item: PeerEntryItem; settle?: { key: string; state: "ended" | "interrupted"; outcome: string | null } }

export class SatelliteWorkers {
  private readonly admitting = new Map<string, Promise<unknown>>();
  private readonly owners = new Map<string, SatelliteOwner>();
  readonly stream: PeerStream;
  /** `<worker>:<core run>` → the run it is (bound when the core starts the run, `bindRun`). */
  private readonly bound = new Map<string, RunRef>();
  /** The run a worker's next core run is: set before `handoff` / `message`, taken when the adapter starts it. */
  private readonly nextRun = new Map<string, RunRef>();
  /** Text deltas joined per `<worker>:<core run>`, until the next other event. */
  private readonly deltas = new Map<string, string>();
  /** Workers a cancel is stopping now (a replayed cancel stops once, CS-11). */
  private readonly cancelling = new Map<string, Promise<unknown>>();
  private writes: StreamWrite[] = [];
  private flushing: Promise<void> | null = null;
  private ready: Promise<void> = Promise.resolve();
  private config: () => SatelliteConfig | null = () => null;

  constructor(private readonly host: SatelliteWorkersHost) {
    this.stream = host.stream ?? new PeerStream({ submit: host.submit, log: host.log, ...(host.now ? { now: host.now } : {}) });
  }

  private now(): number { return this.host.now?.() ?? Date.now(); }

  private guarded(): readonly string[] {
    return this.host.guarded?.() ?? [this.host.dataDir, join(homedir(), ".ssh")];
  }

  /** The engines this satellite declares to the primary: found here, and with a worker adapter. */
  engines(): EngineRow[] {
    return this.host.engines().filter((row) => ADAPTED_ENGINES.has(row.engine));
  }

  /** Engine, model and effort against this satellite's own catalog. Throws the refusal. */
  private checkEngine(cmd: StartCommand): void {
    const row = this.engines().find((entry) => entry.engine === cmd.engine);
    if (!row) throw new ContractError("bad_request", `this satellite runs no ${cmd.engine} workers`);
    if (!row.found) throw new ContractError("bad_request", `${cmd.engine} is not installed on this satellite`);
    if (cmd.engine === "claude") {
      if (cmd.model !== undefined && cmd.model !== "default" && !isClaudeModel(cmd.model)) throw new ContractError("bad_request", `"${cmd.model}" is not a Claude model this satellite knows`);
      if (cmd.effort !== undefined && claudeEffort(cmd.effort) === null) throw new ContractError("bad_request", `Claude takes no effort "${cmd.effort}"`);
    }
  }

  /** Runs `step` after every earlier step of `id` settled (admissions, sends and cancels one key at a time, CS-11). */
  private serial<T>(id: string, step: () => Promise<T>): Promise<T> {
    const prior = this.admitting.get(id) ?? Promise.resolve();
    const mine = prior.then(step, step);
    const settled = mine.then(() => undefined, () => undefined);
    this.admitting.set(id, settled);
    void settled.then(() => { if (this.admitting.get(id) === settled) this.admitting.delete(id); });
    return mine;
  }

  // -------------------------------------------------------------------------------------------
  // Start: botlingd's own start settles the runs it found under way, then opens their cores again

  /**
   * botlingd starts: every run still `running` in `peer_runs` was under way when the satellite stopped or crashed (its
   * engine process was this botlingd's child and lost its pipe): it becomes `interrupted`, with one `peer.interrupted`
   * entry, in one transaction (a crash during it leaves both undone, a second start finds nothing left). Nothing is run
   * again. Then the owners' cores are opened from their ledgers (no engine starts: a core only loads its records, and
   * marks runs under way interrupted), so `status` and a later `send` find the worker; a follow-up starts only after
   * the core's `recover` confirmed the old run's processes are gone (CS-15, core/worker-core).
   */
  open(config: () => SatelliteConfig | null): Promise<void> {
    this.config = config;
    this.ready = (async () => {
      const primaries = await this.host.submit((tx) => {
        const rows = tx.prepare("SELECT key, worker, primaryId, run FROM peer_runs WHERE state = 'running' ORDER BY admittedAt, key").all();
        const touched = new Set<string>();
        for (const row of rows) {
          const ref: RunRef = { key: String(row.key), worker: String(row.worker), run: Number(row.run), primaryId: String(row.primaryId) };
          tx.prepare("UPDATE peer_runs SET state = 'interrupted' WHERE key = ? AND state = 'running'").run(ref.key);
          this.stream.append(tx, ref.primaryId, [{ kind: "peer.interrupted", body: { key: ref.key, worker: ref.worker, run: ref.run, reason: "restart" } }]);
          touched.add(ref.primaryId);
        }
        return [...touched];
      });
      for (const primaryId of primaries) this.stream.committed(primaryId);
      if (primaries.length) this.host.log(`peer workers: runs under way at the last stop marked interrupted (never run again by themselves)`);
      this.reopenCores();
    })();
    return this.ready;
  }

  private reopenCores(): void {
    const root = join(this.host.dataDir, "peer-workers");
    let owners: string[] = [];
    try { owners = readdirSync(root); } catch { return; }
    for (const ownerDir of owners) {
      let cores: string[] = [];
      try { cores = readdirSync(join(root, ownerDir)); } catch { continue; }
      for (const coreDir of cores) {
        let file: CoreFile;
        try {
          file = CoreFile.parse(JSON.parse(readFileSync(join(root, ownerDir, coreDir, "core.json"), "utf8")));
        } catch { continue; }
        try {
          this.coreOf(this.owner(file.botId, file.name), file);
        } catch (error) {
          this.host.log(`peer workers: could not open a worker ledger again: ${peerCleanLine(error instanceof Error ? error.message : String(error), 300)}`);
        }
      }
    }
  }

  // -------------------------------------------------------------------------------------------
  // peer.worker.start

  /** `peer.worker.start`: one worker per key, admissions one key at a time (CS-11). `primary`: whose link asked. */
  start(cmd: StartCommand, config: () => SatelliteConfig | null, primary?: string): Promise<PeerStartResult> {
    this.config = config;
    return this.serial(cmd.key, () => this.admit(cmd, config, primary));
  }

  private async admit(cmd: StartCommand, config: () => SatelliteConfig | null, primary?: string): Promise<PeerStartResult> {
    await this.ready;
    this.checkEngine(cmd);
    const guarded = this.guarded();
    const worker = randomUUID();
    const now = this.now();
    const admitted = await this.host.submit((tx): { known: KeyRow; folder?: undefined; primaryId?: undefined } | { known: null; folder: CheckedFolder; primaryId: string } => {
      const known = keyRow(tx, cmd.key);
      if (known) return { known };
      // The folder is checked inside the transaction that writes the key (config read now) …
      const current = config();
      const folder = checkFolder(current, cmd.folder, guarded);
      const primaryId = primary ?? current!.primary;
      // A cancel that came before this start: the run is never started (CS-11).
      if (tx.prepare("SELECT 1 FROM peer_cancels WHERE key = ?").get(cmd.key)) throw new ContractError("cancelled", "this run was cancelled before it started; it is not started");
      // Unacked entries fill the stream: no new run until the primary acks (nothing unacked is ever dropped).
      if (this.stream.full(tx, primaryId)) throw new ContractError("conflict", "this satellite's peer stream is full of entries the primary has not acknowledged; no new worker starts until it does");
      tx.prepare("INSERT INTO peer_workers (key, worker, owner, folder, task, run, bypass, admittedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(cmd.key, worker, cmd.botId, cmd.folder, cmd.task, cmd.run, cmd.bypassPermissions ? 1 : 0, now);
      insertRun(tx, { key: cmd.key, worker, run: cmd.run, primaryId }, cmd.botId, "start", now);
      return { known: null, folder, primaryId };
    });
    if (admitted.known) return { worker: admitted.known.worker, created: false };
    const ref: RunRef = { key: cmd.key, worker, run: cmd.run, primaryId: admitted.primaryId };
    try {
      // … and again where the engine process starts (the adapter's `cwd()`), after this await (CS-02).
      await this.launch(cmd, admitted.folder, ref);
    } catch (error) {
      this.nextRun.delete(worker);
      await this.host.submit((tx) => {
        tx.prepare("DELETE FROM peer_workers WHERE key = ? AND worker = ?").run(cmd.key, worker);
        tx.prepare("DELETE FROM peer_runs WHERE key = ? AND worker = ?").run(cmd.key, worker);
      });
      if (error instanceof ContractError) throw error;
      throw new ContractError("forbidden", `the worker was not started: ${peerCleanLine(error instanceof Error ? error.message : String(error), 500)}`);
    }
    return { worker, created: true };
  }

  private owner(botId: string, name: string): SatelliteOwner {
    let owner = this.owners.get(botId);
    if (!owner) {
      owner = new SatelliteOwner(botId, name, join(this.host.dataDir, "peer-workers", hashPart(botId, 32)));
      this.owners.set(botId, owner);
    }
    owner.name = name;
    return owner;
  }

  private coreOf(owner: SatelliteOwner, file: CoreFile): WorkerCore {
    const folder: CheckedFolder = file.folder;
    const id = JSON.stringify([folder.id, folder.path, folder.dev, folder.ino, file.bypass]);
    const existing = owner.cores.get(id);
    if (existing) return existing;
    const dir = join(owner.home, hashPart(id, 16));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "core.json"), JSON.stringify(file), { mode: 0o600 });
    const guarded = this.guarded();
    let core: WorkerCore | null = null;
    const inner = this.host.cores.adapter(file.engine, {
      cwd: () => recheckFolder(this.config(), folder, guarded),
      coordinatorName: () => owner.name,
      bypassPermissions: file.bypass,
      workerTools: () => SATELLITE_WORKER_TOOLS,
      notify: (workerId, args) => core!.notifyOwner(workerId, args),
    });
    core = new WorkerCore({
      store: new WorkerLedger(join(dir, "worker-ledger.json")),
      port: { ack: "none", deliver: (report, text) => { this.ended(report.id, report.run, report.status, text); return "taken"; } },
      sink: { item: () => undefined },
      adapters: [this.tapped(inner)],
      ownerSessionId: () => owner.botId,
      log: (line) => this.host.log(`peer worker: ${peerCleanLine(line, 500)}`),
      newId: () => {
        const next = owner.nextId;
        owner.nextId = null;
        if (!next) throw new Error("a satellite worker is recorded only through its admission");
        return next;
      },
      note: (note) => this.noted(note),
    });
    owner.cores.set(id, core);
    return core;
  }

  /**
   * The adapter as the core sees it, with every event of a run also going to the `peer:` stream (normalized
   * `WorkerEvent` form). What is left out (CS-19): `process` (a pid of this machine, meaningless on the primary), and
   * events after the run's `end` (the core drops them too). Text deltas are joined (one entry per text run, not per
   * chunk). The run is bound to its key when the adapter starts it.
   */
  private tapped(inner: WorkerAdapter): WorkerAdapter {
    const start: WorkerAdapter["start"] = (record, words, handle: RunHandle) => {
      this.bindRun(handle.workerId, handle.run);
      return inner.start(record, words, {
        workerId: handle.workerId,
        run: handle.run,
        emit: (event) => { this.onEvent(handle.workerId, handle.run, event); handle.emit(event); },
        setEngineData: (patch) => handle.setEngineData(patch),
      });
    };
    // Every other member is the adapter's own, called on the adapter itself (its state stays in one object).
    return new Proxy(inner, {
      get: (target, prop) => {
        if (prop === "start") return start;
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  }

  /** The adapter starts core run `coreRun` of `worker`: the run the next start or send set up is this one. */
  private bindRun(worker: string, coreRun: number): void {
    const ref = this.nextRun.get(worker);
    if (!ref) return;
    this.nextRun.delete(worker);
    this.bound.set(`${worker}:${coreRun}`, ref);
    void this.host.submit((tx) => { tx.prepare("UPDATE peer_runs SET coreRun = ? WHERE key = ?").run(coreRun, ref.key); })
      .catch((error: unknown) => this.host.log(`peer workers: run ${coreRun} of ${worker} not bound: ${peerCleanLine(String(error), 300)}`));
  }

  private onEvent(worker: string, coreRun: number, event: WorkerEvent): void {
    const id = `${worker}:${coreRun}`;
    const ref = this.bound.get(id);
    if (!ref) return;
    if (event.type === "process") return;
    if (event.type === "textDelta") {
      const joined = (this.deltas.get(id) ?? "") + event.text;
      if (joined.length < DELTA_FLUSH_CHARS) { this.deltas.set(id, joined); return; }
      this.deltas.delete(id);
      this.write({ primaryId: ref.primaryId, item: { kind: "peer.event", body: fitBody({ key: ref.key, worker: ref.worker, run: ref.run, event: { type: "textDelta", text: joined } }) } });
      return;
    }
    this.flushDelta(id, ref);
    this.write({ primaryId: ref.primaryId, item: { kind: "peer.event", body: fitBody({ key: ref.key, worker: ref.worker, run: ref.run, event }) } });
  }

  private flushDelta(id: string, ref: RunRef): void {
    const text = this.deltas.get(id);
    if (text === undefined) return;
    this.deltas.delete(id);
    if (text) this.write({ primaryId: ref.primaryId, item: { kind: "peer.event", body: fitBody({ key: ref.key, worker: ref.worker, run: ref.run, event: { type: "textDelta", text } }) } });
  }

  /** A run's report (its end): one `peer.report` (or `peer.interrupted`), and the run settled, once. */
  private ended(worker: string, coreRun: number, status: string, text: string): void {
    const id = `${worker}:${coreRun}`;
    const ref = this.bound.get(id);
    if (!ref) { this.host.log(`peer worker ${worker} run ${coreRun} ended; its run was settled already (or never bound)`); return; }
    this.flushDelta(id, ref);
    this.bound.delete(id);
    const outcome = outcomeOf(status);
    const run = { key: ref.key, worker: ref.worker, run: ref.run };
    if (outcome === "interrupted") {
      this.write({ primaryId: ref.primaryId, item: { kind: "peer.interrupted", body: { ...run, reason: "restart" } }, settle: { key: ref.key, state: "interrupted", outcome: null } });
    } else {
      this.write({ primaryId: ref.primaryId, item: { kind: "peer.report", body: { ...run, outcome, text: cutText(text, BODY_BYTES - 512) } }, settle: { key: ref.key, state: "ended", outcome } });
    }
  }

  /** app_notify_owner from a run under way: a `peer.note` entry (taken once it is queued for the stream). */
  private noted(note: WorkerNote): boolean {
    const ref = this.bound.get(`${note.id}:${note.run}`);
    if (!ref) return false;
    this.flushDelta(`${note.id}:${note.run}`, ref);
    this.write({
      primaryId: ref.primaryId,
      item: { kind: "peer.note", body: fitBody({ key: ref.key, worker: ref.worker, run: ref.run, kind: note.kind, name: note.name.slice(0, 200), message: note.message, files: note.files.slice(0, 100).map((file) => file.slice(0, 4_096)) }) },
    });
    return true;
  }

  /** Queues a stream write; writes go in order, joined into one transaction per turn of the event loop. */
  private write(write: StreamWrite): void {
    this.writes.push(write);
    this.flushing ??= Promise.resolve().then(() => this.flush());
  }

  private async flush(): Promise<void> {
    while (this.writes.length) {
      const batch = this.writes;
      this.writes = [];
      try {
        const primaries = await this.host.submit((tx) => {
          const touched = new Set<string>();
          for (const write of batch) {
            if (write.settle) {
              // The run is settled once: a run already settled (interrupted at a start) gets no second last entry.
              const changed = tx.prepare("UPDATE peer_runs SET state = ?, outcome = ? WHERE key = ? AND state = 'running'").run(write.settle.state, write.settle.outcome, write.settle.key).changes;
              if (Number(changed) !== 1) continue;
            }
            this.stream.append(tx, write.primaryId, [write.item]);
            touched.add(write.primaryId);
          }
          return [...touched];
        });
        for (const primaryId of primaries) this.stream.committed(primaryId);
      } catch (error) {
        this.host.log(`peer workers: stream write failed: ${peerCleanLine(error instanceof Error ? error.message : String(error), 300)}`);
      }
    }
    this.flushing = null;
  }

  /** Every queued stream write is committed (tests; botlingd's stop). */
  async settled(): Promise<void> {
    while (this.flushing) await this.flushing;
  }

  private async launch(cmd: StartCommand, folder: CheckedFolder, ref: RunRef): Promise<void> {
    const owner = this.owner(cmd.botId, peerCleanLine(cmd.bot, 200));
    const core = this.coreOf(owner, { botId: cmd.botId, name: owner.name, engine: cmd.engine, bypass: cmd.bypassPermissions, folder });
    owner.nextId = ref.worker;
    this.nextRun.set(ref.worker, ref);
    let started;
    try {
      // `handoff` takes the id synchronously (`newId`, before its first await): the row's worker is the core's record.
      started = core.handoff(core.workerHostKind, {
        instructions: cmd.instructions, name: peerCleanLine(cmd.name, 200), engine: cmd.engine,
        ...(cmd.model !== undefined ? { model: cmd.model } : {}), ...(cmd.effort !== undefined ? { effort: cmd.effort } : {}),
      });
    } finally {
      owner.nextId = null;
    }
    const result = await started;
    if (result.task_id !== ref.worker) throw new ContractError("internal", "the satellite recorded the worker under another id");
  }

  /** The core and record of `worker`, wherever its owner's cores keep it now. */
  private find(owner: string, worker: string): { core: WorkerCore; record: WorkerLedgerRecord } | null {
    for (const core of this.owners.get(owner)?.cores.values() ?? []) {
      const record = core.get(worker);
      if (record) return { core, record };
    }
    return null;
  }

  // -------------------------------------------------------------------------------------------
  // peer.worker.send / peer.worker.cancel

  /**
   * `peer.worker.send`: a follow-up run with its own key. A known key answers `accepted` again and starts nothing
   * (CS-11); a worker at work answers `busy` (nothing stored: the primary may send the same key later); an ended
   * worker that cannot run again answers `ended`. Sends run one key at a time and one worker at a time.
   */
  send(cmd: SendCommand, primary?: string): Promise<PeerSendResult> {
    return this.serial(cmd.key, () => this.serial(`worker:${cmd.worker}`, () => this.sendOne(cmd, primary)));
  }

  private async sendOne(cmd: SendCommand, primary?: string): Promise<PeerSendResult> {
    await this.ready;
    const now = this.now();
    const admitted = await this.host.submit((tx): { known: true } | { known: false; owner: string; primaryId: string } => {
      if (runRow(tx, cmd.key)) return { known: true };
      if (tx.prepare("SELECT 1 FROM peer_cancels WHERE key = ?").get(cmd.key)) throw new ContractError("cancelled", "this run was cancelled before it started; it is not started");
      const started = tx.prepare("SELECT owner FROM peer_workers WHERE worker = ?").get(cmd.worker);
      if (!started) throw new ContractError("not_found", "this satellite has no such worker");
      const primaryId = primary ?? this.config()?.primary;
      if (!primaryId) throw new ContractError("forbidden", "this satellite has no valid satellite.json; it serves no primary");
      if (this.stream.full(tx, primaryId)) throw new ContractError("conflict", "this satellite's peer stream is full of entries the primary has not acknowledged; nothing new runs until it does");
      return { known: false, owner: String(started.owner), primaryId };
    });
    if (admitted.known) return { state: "accepted" };
    const found = this.find(admitted.owner, cmd.worker);
    if (!found) return { state: "ended" };
    if (found.record.status === "running") return { state: "busy" };
    const ref: RunRef = { key: cmd.key, worker: cmd.worker, run: cmd.run, primaryId: admitted.primaryId };
    await this.host.submit((tx) => {
      if (runRow(tx, cmd.key)) return;
      insertRun(tx, ref, admitted.owner, "send", now);
    });
    // Checked again after that await (CS-02): the worker may have started a run (or been cancelled) meanwhile.
    const again = this.find(admitted.owner, cmd.worker);
    if (!again || again.record.status === "running") {
      await this.host.submit((tx) => { tx.prepare("DELETE FROM peer_runs WHERE key = ? AND coreRun IS NULL").run(cmd.key); });
      return { state: again ? "busy" : "ended" };
    }
    this.nextRun.set(cmd.worker, ref);
    try {
      await again.core.message({ task_id: cmd.worker, message: cmd.message });
    } catch (error) {
      this.nextRun.delete(cmd.worker);
      await this.host.submit((tx) => { tx.prepare("DELETE FROM peer_runs WHERE key = ? AND coreRun IS NULL").run(cmd.key); });
      this.host.log(`peer worker ${cmd.worker}: follow-up refused: ${peerCleanLine(error instanceof Error ? error.message : String(error), 300)}`);
      return { state: "ended" };
    }
    return { state: "accepted" };
  }

  /**
   * `peer.worker.cancel`: stops the worker any run's key names (also a key whose start the primary sent but never
   * heard back from). A key this satellite does not know yet is remembered: its start, if it comes, is refused. A
   * replayed cancel stops once (a worker not at work, or already being stopped, is left alone). Answers `noted`.
   */
  cancel(cmd: CancelCommand): Promise<PeerCancelResult> {
    return this.serial(cmd.key, async () => {
      await this.ready;
      const now = this.now();
      const target = await this.host.submit((tx) => {
        const run = runRow(tx, cmd.key);
        if (run) return { worker: run.worker, owner: run.owner };
        const start = keyRow(tx, cmd.key);
        if (start) return { worker: start.worker, owner: start.owner };
        tx.prepare("INSERT OR IGNORE INTO peer_cancels (key, at) VALUES (?, ?)").run(cmd.key, now);
        return null;
      });
      if (!target) return { noted: true };
      const busy = this.cancelling.get(target.worker);
      if (busy) { await busy.catch(() => undefined); return { noted: true }; }
      const found = this.find(target.owner, target.worker);
      if (!found || found.record.status !== "running") return { noted: true };
      // The core makes no report for a run it stopped (lives.ts `stop`): the run's `peer.report` (cancelled) is
      // written here, settling the run once like any other end.
      const stopping = found.core.cancel(target.worker).then(() => {
        const after = this.find(target.owner, target.worker);
        if (after && after.record.status === "stopped") this.ended(target.worker, after.record.run, "stopped", after.record.report.text ?? "");
      }).finally(() => this.cancelling.delete(target.worker));
      this.cancelling.set(target.worker, stopping);
      await stopping.catch((error: unknown) => this.host.log(`peer worker ${target.worker}: cancel: ${peerCleanLine(error instanceof Error ? error.message : String(error), 300)}`));
      return { noted: true };
    });
  }

  // -------------------------------------------------------------------------------------------
  // peer.worker.status

  /** `peer.worker.status`: one item per key asked, in order (start and send keys alike). */
  async status(cmd: StatusCommand): Promise<PeerStatusResult> {
    await this.ready;
    const keys = cmd.keys.slice(0, PEER_STATUS_MAX);
    const rows = await this.host.submit((tx) => keys.map((key) => ({ run: runRow(tx, key), start: keyRow(tx, key) })));
    const items: PeerStatusResult["items"] = keys.map((key, index) => {
      const { run, start } = rows[index]!;
      if (run) {
        if (run.state === "interrupted") return { key, worker: run.worker, run: run.run, state: "interrupted" };
        if (run.state === "ended") {
          const outcome = run.outcome === "done" || run.outcome === "failed" || run.outcome === "cancelled" ? run.outcome : "failed";
          return { key, worker: run.worker, run: run.run, state: "ended", outcome };
        }
        // Still `running`: `open` settled every run of an earlier botlingd, so this one is this botlingd's, under way or
        // with its end still in the write queue (its core may have trimmed the finished record already: no core lookup,
        // a finished worker is never reported `interrupted`). The end follows on the `peer:` stream.
        return { key, worker: run.worker, run: run.run, state: "running" };
      }
      // A start row without its run row (admitted before v22): this satellite restarted since; never run again.
      if (start) return { key, worker: start.worker, run: start.run, state: "interrupted" };
      return { key, state: "unknown" };
    });
    return { items };
  }

  /** Stops every satellite worker (botlingd stopping): runs under way are interrupted; their entries are written. */
  async close(): Promise<void> {
    await Promise.all([...this.owners.values()].flatMap((owner) => [...owner.cores.values()].map((core) => core.close())));
    await this.settled();
  }
}

// ---------------------------------------------------------------------------------------------
// The real adapter: `claude` in the checked folder

/** The tools a satellite Claude worker may use without asking (its permission setting decides the rest). */
const SATELLITE_ALLOWED_TOOLS = ["Bash", "Read", "Edit", "Write", "Glob", "Grep"];

/** The Claude adapter of a satellite: the `claude` CLI at `command`, no browser, no tab tools, no plugins. */
export function claudeSatelliteCores(command: () => string, head: (config: HeadConfig, handlers: HeadHandlers) => ClaudeWorkerHead): SatelliteCoreFactory {
  return {
    adapter(engine, options) {
      if (engine !== "claude") throw new ContractError("bad_request", `this satellite runs no ${engine} workers`);
      const adapterOptions: ClaudeAdapterOptions = {
        base: () => ({ command: command(), cwd: options.cwd(), sessionId: "", resume: false, allowedTools: SATELLITE_ALLOWED_TOOLS, bypassPermissions: options.bypassPermissions }),
        cwd: options.cwd,
        coordinatorName: options.coordinatorName,
        subagentModel: () => null,
        workerTools: options.workerTools,
      };
      const adapter = new ClaudeWorkerAdapter(adapterOptions, head);
      adapter.notify = (id, args) => ({ ...(options.notify(id, args) as object), message: "Sent to your owner. Keep working; an answer, if any, joins this run as a message." });
      return adapter;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The dispatcher entries (dispatch.ts `PEER_HANDLERS`)

function workersOf(host: { workers?(): SatelliteWorkers | null }): SatelliteWorkers {
  const workers = host.workers?.() ?? null;
  if (!workers) throw new ContractError("bad_request", "this satellite does not offer workers");
  return workers;
}

/** R10's entries `peer.worker.start` / `peer.worker.status`, R11's `peer.worker.send` / `peer.worker.cancel`. */
export const PEER_WORKER_HANDLERS: Pick<PeerHandlerTable, "peer.worker.start" | "peer.worker.status" | "peer.worker.send" | "peer.worker.cancel"> = {
  "peer.worker.start": (host) => (cmd, context) => workersOf(host).start(cmd, () => host.config(), context.primary),
  "peer.worker.status": (host) => (cmd) => workersOf(host).status(cmd),
  "peer.worker.send": (host) => (cmd, context) => workersOf(host).send(cmd, context.primary),
  "peer.worker.cancel": (host) => (cmd) => workersOf(host).cancel(cmd),
};

// ---------------------------------------------------------------------------------------------
// botlingd's wiring (botlingd-start.ts `startSessions`, satellite mode only)

/**
 * The engines found in the service's environment: `claude` as `BOTLING_CLAUDE_PATH` or on `PATH`. Whether it is signed
 * in is not asked of the CLI here (that would run it at every welcome): `signedIn` is `found`, and a run that is not
 * signed in fails on its own and is reported as failed.
 */
export function localEngines(env: Record<string, string | undefined>): () => EngineRow[] {
  return () => {
    const command = env.BOTLING_CLAUDE_PATH?.trim() || "claude";
    const path = resolveExecutable(command, Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string")));
    let found = false;
    try { found = path.includes("/") && statSync(path).isFile(); } catch { found = false; }
    return [{ engine: "claude", found, signedIn: found }];
  };
}

/** The satellite's workers over botlingd's store: real `claude` workers in the allowed folders. */
export function satelliteWorkers(options: { dataDir: string; submit<T>(command: (tx: Db) => T): Promise<T>; env: Record<string, string | undefined>; log(line: string): void }): SatelliteWorkers {
  const env = options.env;
  return new SatelliteWorkers({
    dataDir: options.dataDir,
    submit: options.submit,
    engines: localEngines(env),
    cores: claudeSatelliteCores(() => env.BOTLING_CLAUDE_PATH?.trim() || "claude", (config, handlers) => new ClaudeHead(config, handlers)),
    log: options.log,
  });
}
