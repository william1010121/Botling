// Satellite workers (design P, docs/remote-server-ssh.md "`peer` requests" and "Idempotent start keys", card R10): the
// satellite's `peer.worker.start` and `peer.worker.status`.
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
// only: no coordinator turn, no head; reports and notes go to the `peer:` stream (R11 fills `onReport` / `onNote`).
//
// The satellite inventory: a satellite worker gets `app_notify_owner` only. No `host` (no chaining to another machine),
// no `app_browser_*` (the browser is on the Mac), no Note tools (the Note is on the primary), no tab tools, no
// `app_handoff` (no worker has one). Its prompt names no tool it lacks (CS-18, test/unit/peer-workers.test.ts).
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { isClaudeModel } from "../../contract/claude-model";
import { ContractError, PEER_STATUS_MAX, type PeerCapabilities, type PeerStartResult, type PeerStatusResult } from "../../contract";
import { claudeEffort, ClaudeWorkerAdapter, CLAUDE_WORKER_TOOLS, type ClaudeAdapterOptions, type ClaudeWorkerHead } from "../../core/agent/claude-workers";
import { ClaudeHead, type AppToolSpec, type HeadConfig, type HeadHandlers } from "../../core/agent/head";
import { resolveExecutable } from "../../core/process/executable";
import { WorkerCore, WorkerLedger, type WorkerAdapter, type WorkerLedgerRecord } from "../../core/worker-core";
import type { Db } from "../store";
import type { SatelliteConfig } from "./config";
import { peerCleanLine } from "./clean-line";
import type { PeerCommandOf, PeerHandlerTable } from "./dispatch";

type StartCommand = PeerCommandOf<"peer.worker.start">;
type StatusCommand = PeerCommandOf<"peer.worker.status">;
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
// The key table (server.db `peer_workers`, migration v20)

interface KeyRow { key: string; worker: string; owner: string; folder: string; task: string; run: number; bypass: number; admittedAt: number }

function keyRow(tx: Db, key: string): KeyRow | null {
  const row = tx.prepare("SELECT key, worker, owner, folder, task, run, bypass, admittedAt FROM peer_workers WHERE key = ?").get(key);
  if (!row) return null;
  return {
    key: String(row.key), worker: String(row.worker), owner: String(row.owner), folder: String(row.folder), task: String(row.task),
    run: Number(row.run), bypass: Number(row.bypass), admittedAt: Number(row.admittedAt),
  };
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
  /** R11: a worker's report (its run ended) for the `peer:` stream. Absent: logged only. */
  onReport?(owner: string, worker: string, run: number, text: string): void;
  /** R11: a worker's app_notify_owner for the `peer:` stream. Absent: not delivered (the tool says so). */
  onNote?(owner: string, worker: string, run: number, text: string): boolean;
}

/** sha256 hex of `text`, cut to `length` (a path part made from an outside id: never the id itself). */
function hashPart(text: string, length: number): string {
  return createHash("sha256").update(text).digest("hex").slice(0, length);
}

export class SatelliteWorkers {
  private readonly admitting = new Map<string, Promise<unknown>>();
  private readonly owners = new Map<string, SatelliteOwner>();

  constructor(private readonly host: SatelliteWorkersHost) {}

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

  /** `peer.worker.start`: one worker per key, admissions one key at a time (CS-11). */
  start(cmd: StartCommand, config: () => SatelliteConfig | null): Promise<PeerStartResult> {
    const prior = this.admitting.get(cmd.key) ?? Promise.resolve();
    const mine = prior.then(() => this.admit(cmd, config), () => this.admit(cmd, config));
    const settled = mine.then(() => undefined, () => undefined);
    this.admitting.set(cmd.key, settled);
    void settled.then(() => { if (this.admitting.get(cmd.key) === settled) this.admitting.delete(cmd.key); });
    return mine;
  }

  private async admit(cmd: StartCommand, config: () => SatelliteConfig | null): Promise<PeerStartResult> {
    this.checkEngine(cmd);
    const guarded = this.guarded();
    const worker = randomUUID();
    const now = this.host.now?.() ?? Date.now();
    const admitted = await this.host.submit((tx): { known: KeyRow; folder?: undefined } | { known: null; folder: CheckedFolder } => {
      const known = keyRow(tx, cmd.key);
      if (known) return { known };
      // The folder is checked inside the transaction that writes the key (config read now) …
      const folder = checkFolder(config(), cmd.folder, guarded);
      tx.prepare("INSERT INTO peer_workers (key, worker, owner, folder, task, run, bypass, admittedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(cmd.key, worker, cmd.botId, cmd.folder, cmd.task, cmd.run, cmd.bypassPermissions ? 1 : 0, now);
      return { known: null, folder };
    });
    if (admitted.known) return { worker: admitted.known.worker, created: false };
    try {
      // … and again where the engine process starts (the adapter's `cwd()`), after this await (CS-02).
      await this.launch(cmd, admitted.folder, worker, config, guarded);
    } catch (error) {
      await this.host.submit((tx) => { tx.prepare("DELETE FROM peer_workers WHERE key = ? AND worker = ?").run(cmd.key, worker); });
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

  private coreOf(owner: SatelliteOwner, cmd: StartCommand, folder: CheckedFolder, config: () => SatelliteConfig | null, guarded: readonly string[]): WorkerCore {
    const id = JSON.stringify([folder.id, folder.path, folder.dev, folder.ino, cmd.bypassPermissions]);
    const existing = owner.cores.get(id);
    if (existing) return existing;
    const dir = join(owner.home, hashPart(id, 16));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let core: WorkerCore | null = null;
    const adapter = this.host.cores.adapter(cmd.engine, {
      cwd: () => recheckFolder(config(), folder, guarded),
      coordinatorName: () => owner.name,
      bypassPermissions: cmd.bypassPermissions,
      workerTools: () => SATELLITE_WORKER_TOOLS,
      notify: (workerId, args) => core!.notifyOwner(workerId, args),
    });
    core = new WorkerCore({
      store: new WorkerLedger(join(dir, "worker-ledger.json")),
      port: {
        ack: "none",
        deliver: (report, text) => {
          if (this.host.onReport) this.host.onReport(owner.botId, report.id, report.run, text);
          else this.host.log(`peer worker ${report.id} run ${report.run} ended (no peer: stream yet)`);
          return "taken";
        },
      },
      sink: { item: () => undefined },
      adapters: [adapter],
      ownerSessionId: () => owner.botId,
      log: (line) => this.host.log(`peer worker: ${peerCleanLine(line, 500)}`),
      newId: () => {
        const next = owner.nextId;
        owner.nextId = null;
        if (!next) throw new Error("a satellite worker is recorded only through its admission");
        return next;
      },
      note: (note, text) => this.host.onNote?.(owner.botId, note.id, note.run, text) ?? false,
    });
    owner.cores.set(id, core);
    return core;
  }

  private async launch(cmd: StartCommand, folder: CheckedFolder, worker: string, config: () => SatelliteConfig | null, guarded: readonly string[]): Promise<void> {
    const owner = this.owner(cmd.botId, peerCleanLine(cmd.bot, 200));
    const core = this.coreOf(owner, cmd, folder, config, guarded);
    owner.nextId = worker;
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
    if (result.task_id !== worker) throw new ContractError("internal", "the satellite recorded the worker under another id");
  }

  /** The record of `worker`, wherever its owner's cores keep it now. */
  private recordOf(row: KeyRow): { record: WorkerLedgerRecord; live: boolean } | null {
    const owner = this.owners.get(row.owner);
    for (const core of owner?.cores.values() ?? []) {
      const record = core.get(row.worker);
      if (record) return { record, live: true };
    }
    return null;
  }

  /** `peer.worker.status`: one item per key asked, in order. */
  async status(cmd: StatusCommand): Promise<PeerStatusResult> {
    const keys = cmd.keys.slice(0, PEER_STATUS_MAX);
    const rows = await this.host.submit((tx) => keys.map((key) => keyRow(tx, key)));
    const items: PeerStatusResult["items"] = keys.map((key, index) => {
      const row = rows[index];
      if (!row) return { key, state: "unknown" };
      const found = this.recordOf(row);
      // Admitted but not in a live core: this satellite restarted since (or crashed while starting it). R11 settles
      // such runs as `interrupted` entries on the `peer:` stream; the start is never run again (no re-run).
      if (!found) return { key, worker: row.worker, run: row.run, state: "interrupted" };
      const { record } = found;
      const run = Math.max(1, record.run);
      switch (record.status) {
        case "new": case "running": return { key, worker: row.worker, run, state: "running" };
        case "done": return { key, worker: row.worker, run, state: "ended", outcome: "done" };
        case "failed": return { key, worker: row.worker, run, state: "ended", outcome: "failed" };
        case "stopped": return { key, worker: row.worker, run, state: "ended", outcome: "cancelled" };
        case "interrupted": return { key, worker: row.worker, run, state: "interrupted" };
      }
    });
    return { items };
  }

  /** Stops every satellite worker (botlingd stopping). */
  async close(): Promise<void> {
    await Promise.all([...this.owners.values()].flatMap((owner) => [...owner.cores.values()].map((core) => core.close())));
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

/** R10's entries: `peer.worker.start` and `peer.worker.status`. */
export const PEER_WORKER_HANDLERS: Pick<PeerHandlerTable, "peer.worker.start" | "peer.worker.status"> = {
  "peer.worker.start": (host) => (cmd) => workersOf(host).start(cmd, () => host.config()),
  "peer.worker.status": (host) => (cmd) => workersOf(host).status(cmd),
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
