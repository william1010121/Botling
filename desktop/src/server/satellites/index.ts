// The satellite registry wired to botlingd (design P, card R04): the `satellites.*` contract commands
// (contract/satellites.ts), which botlingd answers before the core (BotlingdEngine `serverRun`). Loaded on the first
// such command, so the entry files keep no new static import (startup-imports).
import { ContractError, type Command, type ErrorCode } from "../../contract";
import type { SatelliteStatusView, SatelliteView } from "../../contract/satellites";
import { readSettings, satellitesSwitchOn } from "../../core/settings";
import { Layout } from "../../core/store/workspace";
import type { Db, ServerStore } from "../store";
import { SatelliteRegistry, SatelliteRegistryError, SSH_ALIAS, type Satellite, type SatelliteErrorCode } from "./registry";
import { peerCleanLine } from "../peer/clean-line";
import { SatelliteContentRelay, type ReadLink } from "./content-relay";
import { SatelliteLinks, type PeerLink, type PeerLinkStatus } from "./link";
import { SatelliteServers } from "./servers";
import { SatelliteSetupRuns, type SatelliteSetupRunner } from "./setup-runs";
import { forgetSatellitePrompt } from "../../core/machine-prompts";
import { bundleRefusal, bundleVersionAt } from "./bundle-source";
import { satelliteSetupRunner, workersRunningSeam, type SetupRunnerHost } from "./setup-runner";
import type { InstallHost } from "./install";
import { listHostAliases } from "./ssh-hosts";
import { SshTransport } from "./ssh";
import { SatelliteSupervisors, SshSupervisor, systemClock, type SupervisedTransport, type SupervisorClock, type SupervisorOptions, type SupervisorState } from "./supervisor";
import { linkMethodsOf } from "./workers-source";

export * from "./registry";
export { QUEUE_MAX, READ_TIMEOUT_MS, SatelliteContentRelay, type ContentReadCommand, type ReadLink } from "./content-relay";
export { SatelliteSupervisors, SshSupervisor } from "./supervisor";
export { SatelliteServers, satelliteEntry, satelliteRow, SERVER_ROW_PREFIX } from "./servers";
export { SatelliteSetupRuns, type SatelliteSetupOutcome, type SatelliteSetupRunner } from "./setup-runs";
export { satellitePeerLink } from "./workers-source";
export { PeerCursorStore } from "./peer-cursors";
export { satelliteBundleDir, bundleVersionAt, SATELLITE_BUNDLE_FOLDER } from "./bundle-source";
export { satelliteSetupRunner, workersRunningSeam, SetupRunError } from "./setup-runner";

export interface SatelliteWiring {
  dataDir: string;
  store: Pick<ServerStore, "submit">;
  reader: () => Db;
  /** The satellite's real path of a folder (over the app's SSH master); absent until the transport exists. */
  realFolder?: (alias: string, path: string) => Promise<string>;
  /** The satellite's data folder and `~/.ssh` as real paths there; absent until the transport exists. */
  protectedFolders?: (alias: string) => Promise<readonly string[]>;
  /** Sets a satellite up over its SSH master with this build's bundle (R08); absent until the transport and bundle exist. */
  setupRunner?: SatelliteSetupRunner;
  /** This build's satellite bundle version (`<version>+<sha256>`), shown on a run. */
  bundleVersion?: () => string | null;
  /**
   * R-ship: with this, and no `setupRunner`, `satellites.setup` runs R08's setup over the satellite's own SSH master
   * (its supervisor's transport) with the bundle in `bundleDir` (satelliteBundleDir), as the satellite of `primary`
   * (this server's id). A missing bundle refuses every start (preflight); `bundleVersion` defaults to its version file.
   */
  setup?: {
    bundleDir: string | null;
    primary: string;
    /** R12's ledger rows naming the satellite (null: unreadable). Absent: this build has no ledger (CS-19, setup-runner.ts). */
    ledgerRows?: (satelliteId: string) => number | null;
    /** Tests: setUpSatelliteHost knobs and stand-in. */
    setupOptions?: SetupRunnerHost["setupOptions"];
    setUp?: SetupRunnerHost["setUp"];
  };
  /** The ssh config's `Host` aliases (default: ~/.ssh/config through listHostAliases). */
  aliases?: () => string[];
  /**
   * The link R18's relay reads for a satellite. Default (review R-wire): the same SatelliteLinks the reconcile fills
   * (`links.get`), so the relay and the supervisors share one link per satellite; tests give their own.
   */
  links?: (satelliteId: string) => ReadLink | undefined;
  /**
   * R15: this server's own table stream (`srv:<self>`) and the feed to tell when `server:` rows were written. Absent:
   * no rows are kept (entries for `welcome` still are).
   */
  ownTable?: { stream: string; rowsWritten(): void };
  log?: (line: string) => void;
  /**
   * R-wire: makes a satellite's link over its supervisor (R09 `PeerLink` with `sshPeerConnector`). Absent: no link is
   * made (botlingd has no `peer:` entry sink, R12's ledger, nor the satellite's socket and token paths yet).
   */
  peerLink?: (satellite: Satellite, supervisor: SshSupervisor) => PeerLink;
  /** R12-wire: told after a satellite was removed from the registry (its workers' runs end `gone`, with a report). */
  removed?: (satelliteId: string) => void;
  /** The SSH transport of one satellite (default R03's SshTransport on `dataDir`). */
  transport?: (alias: string, hooks: { onMasterGone: () => void }) => SupervisedTransport;
  /** Supervisor knobs for tests (clock, agent, backoff random, alias lookup). */
  supervisor?: Pick<SupervisorOptions, "clock" | "random" | "agent" | "aliasInConfig">;
  /** How often the switch and registry are read again to start or stop supervisors (ms; default RECONCILE_MS). */
  reconcileMs?: number;
}

/** The switch and the registry are read again this often: a switch turned off stops every supervisor within it. */
export const RECONCILE_MS = 5_000;
/** A removed satellite's master that was not confirmed gone is stopped again this many times (1 s, 2 s, 4 s … apart). */
export const STOP_RETRIES = 6;
const STOP_RETRY_BASE_MS = 1_000;

const NO_SSH = "Satellite folders can be set once the satellite is reachable over SSH (not in this build yet).";
const unavailable = async (): Promise<never> => { throw new SatelliteRegistryError("unavailable", NO_SSH); };

/** The registry on botlingd's store; the switch is settings.json's `experimentalSatellites`, read on every check. */
export function satelliteRegistry(wiring: SatelliteWiring): SatelliteRegistry {
  return new SatelliteRegistry({
    submit: (command) => wiring.store.submit((tx) => command(tx)),
    reader: wiring.reader,
    switchOn: () => satellitesSwitchOn(readSettings(Layout.settings(wiring.dataDir))),
    // Temporary until R07 (setup step 4 over R03's master: `realpath -e` and the data folder / ~/.ssh lookup on the
    // satellite): no folder can be resolved yet, so none is stored unresolved.
    realFolder: wiring.realFolder ?? unavailable,
    protectedFolders: wiring.protectedFolders ?? unavailable,
    now: () => Date.now(),
  });
}

/** What the window sees of a satellite. */
export function satelliteView(satellite: Satellite): SatelliteView {
  return {
    id: satellite.id, alias: satellite.alias, name: satellite.name, state: satellite.state,
    folders: satellite.folders.map(({ id, label, path }) => ({ id, label, path })),
    bundle: satellite.bundle, addedAt: satellite.addedAt, setupAt: satellite.setupAt,
    ...(satellite.corrupt ? { corrupt: true as const } : {}),
  };
}

const MESSAGE_MAX = 600;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const SWITCH_OFF = "SSH satellites are turned off (Settings → Developer).";
/** A transport's `exec` (SshTransport has one), bound to it, for a wrapper to pass on; none when it has none. */
const execOf = (inner: SupervisedTransport): Partial<Pick<InstallHost, "exec">> => {
  const exec = (inner as Partial<Pick<InstallHost, "exec">>).exec;
  return typeof exec === "function" ? { exec: (command, opts) => exec.call(inner, command, opts) } : {};
};

function sshView(state: SupervisorState | undefined): SatelliteStatusView["ssh"] {
  if (!state) return null;
  if (state.kind === "stopped") return { kind: "stopped", reason: state.reason, message: peerCleanLine(state.message, MESSAGE_MAX) };
  if (state.kind === "waiting") return { kind: "waiting", reason: state.why, ...(state.error ? { message: peerCleanLine(state.error, MESSAGE_MAX) } : {}) };
  return { kind: state.kind };
}

function linkView(status: PeerLinkStatus | undefined): SatelliteStatusView["link"] {
  if (!status) return null;
  const { state } = status;
  const base = { linkedAt: status.linkedAt, bundle: status.bundle === null ? null : peerCleanLine(status.bundle, 200), engines: [...status.offers.engines] };
  if (state.kind === "stopped") return { kind: "stopped", reason: state.reason, message: peerCleanLine(state.message, MESSAGE_MAX), ...base };
  if (state.kind === "waiting") return { kind: "waiting", message: peerCleanLine(state.error, MESSAGE_MAX), ...base };
  return { kind: state.kind, ...base };
}

const CODES: ReadonlyMap<SatelliteErrorCode, ErrorCode> = new Map<SatelliteErrorCode, ErrorCode>([
  ["forbidden", "forbidden"], ["invalid", "bad_request"], ["not_found", "not_found"], ["conflict", "conflict"], ["unavailable", "conflict"],
]);

export interface SatelliteCommands {
  readonly registry: SatelliteRegistry;
  /** One SSH supervisor per satellite (R05); `satellites.wake` checks their masters. */
  readonly supervisors: SatelliteSupervisors;
  /** Setup runs (R19); `handoffRefusal(id)` is what R12/R13 ask before a handoff to a satellite. */
  readonly setupRuns: SatelliteSetupRuns;
  /** Preview reads relayed to the satellites (R18). */
  readonly relay: SatelliteContentRelay;
  /** One peer link per satellite (R09); empty until a link is made for one. */
  readonly links: SatelliteLinks;
  /** R15: the satellites as `welcome.servers` entries and `server:` rows of the own table. */
  readonly servers: SatelliteServers;
  /**
   * R-wire: starts a supervisor (and, with `peerLink`, a link) for every satellite while the switch is on, and stops
   * those of removed satellites, or all of them when the switch is off. Runs one at a time; repeated every RECONCILE_MS
   * once `watch()` was called.
   */
  reconcile(): Promise<void>;
  /** Calls reconcile now and every RECONCILE_MS until close() (botlingd start). */
  watch(): void;
  /**
   * Stops the rows' poll, the reconcile, every link and every supervisor (botlingd stop). True once every master's
   * process group is confirmed gone (CS-15); false is logged and the next start's supervisors check the socket first.
   */
  close(): Promise<boolean>;
  /** Answers one `satellites.*` command; a refusal is a ContractError (its code and text reach the window). */
  run(cmd: Command): Promise<unknown>;
}

export function satelliteCommands(wiring: SatelliteWiring): SatelliteCommands {
  const registry = satelliteRegistry(wiring);
  const log = wiring.log ?? (() => undefined);
  const clock: SupervisorClock = wiring.supervisor?.clock ?? systemClock;
  const supervisors = new SatelliteSupervisors({ clock, log });
  const links = new SatelliteLinks(log);
  const ownTable = wiring.ownTable;
  const servers = new SatelliteServers({
    registry, links, submit: (command) => wiring.store.submit((tx) => command(tx)), reader: wiring.reader,
    ownStream: ownTable?.stream ?? "", rowsWritten: () => ownTable?.rowsWritten(), log,
  });
  if (ownTable) servers.start();
  // A registry change shows in the `server:` rows at once (the poll is the fallback).
  const changed = <T>(value: T): T => { if (ownTable) void servers.sync(); return value; };
  const switchOn = () => satellitesSwitchOn(readSettings(Layout.settings(wiring.dataDir)));
  // R-ship: the wired runner (closures: allowedFor, supervisors and links are read when a run starts, not now).
  const setup = wiring.setup;
  const runner = wiring.setupRunner ?? (setup ? satelliteSetupRunner({
    bundleDir: setup.bundleDir, primary: setup.primary,
    transport: (satelliteId) => supervisors.get(satelliteId)?.transport,
    allowed: (satelliteId) => allowedFor(satelliteId)(),
    workersRunning: workersRunningSeam({
      link: (satelliteId) => links.get(satelliteId)?.status(),
      allowed: (satelliteId) => allowedFor(satelliteId)(),
      ...(setup.ledgerRows ? { ledgerRows: setup.ledgerRows } : {}),
    }),
    ...(setup.setupOptions ? { setupOptions: setup.setupOptions } : {}),
    ...(setup.setUp ? { setUp: setup.setUp } : {}),
  }) : undefined);
  const bundleVersion = wiring.bundleVersion ?? (setup ? () => bundleVersionAt(setup.bundleDir) : undefined);
  const setupRuns = new SatelliteSetupRuns({
    registry, switchOn, now: () => Date.now(), log,
    // A run that recorded a set-up satellite changes its `server:` row too.
    recorded: () => { changed(undefined); },
    ...(runner ? { runner } : {}),
    ...(bundleVersion ? { bundleVersion } : {}),
    ...(setup ? { preflight: () => bundleRefusal(setup.bundleDir) } : {}),
  });
  // ---- R-wire: supervisors and links follow the switch and the registry ----
  let closed = false;
  /** Aborted by close(): a stop retry waiting out its delay tries once more at once instead (botlingd stop never waits a minute). */
  const closing = new AbortController();
  let watchStop: (() => void) | undefined;
  const switchSafe = () => { try { return switchOn(); } catch { return false; } }; // unreadable settings: off (fail closed)
  /** A new master may start for `satelliteId` only now (asked right before each spawn, CS-02). */
  const allowedFor = (satelliteId: string) => () => {
    if (closed || !switchSafe()) return false;
    const satellite = registry.resolve(satelliteId);
    return satellite !== null && satellite.state !== "gone" && !satellite.corrupt;
  };
  const makeTransport = wiring.transport ?? ((alias: string, hooks: { onMasterGone: () => void }) =>
    new SshTransport({ alias, dataDir: wiring.dataDir, log, onMasterGone: hooks.onMasterGone }));
  /**
   * Stops under way: `first` once the link and the supervisor's first stop ended (what a command or reconcile waits
   * for), `all` once the master is confirmed gone or the retries ran out (what close() waits for). While an entry is
   * here no new supervisor is made for that satellite.
   */
  const stopping = new Map<string, { first: Promise<void>; all: Promise<boolean>; supervisor: SshSupervisor | undefined }>();
  /**
   * CS-15 within one run (review R-wire): a master whose group a stop could not confirm gone, by alias (the control
   * socket is per alias). It outlives the stop's retries: a later supervisor on that alias (the switch on again, the
   * satellite added again) stops it first and starts no master until that is confirmed (`guarded`), and close() tries
   * it once more.
   */
  const unconfirmed = new Map<string, SshSupervisor>();
  /** The transport a supervisor gets: `released()` first ends this run's unconfirmed master on the alias, then asks the socket. */
  const guarded = (inner: SupervisedTransport): SupervisedTransport => ({
    // R-ship: the setup runner execs over the same master (review R-ship: without this every setup failed as `ssh`).
    ...execOf(inner),
    get alias() { return inner.alias; },
    get masterState() { return inner.masterState; },
    resolve: () => inner.resolve(),
    startMaster: (env) => inner.startMaster(env),
    check: () => inner.check(),
    stop: (graceMs) => inner.stop(graceMs),
    released: async () => {
      const old = unconfirmed.get(inner.alias);
      if (old) {
        if (!(await old.stop().catch(() => false))) return false;
        if (unconfirmed.get(inner.alias) === old) unconfirmed.delete(inner.alias);
        log(`satellites: the old ssh master for ${inner.alias} is gone; a new one may start`);
      }
      return inner.released ? inner.released() : true;
    },
    // R12-wire (review): the link's forward, token read and $HOME probe go over the same master (workers-source.ts).
    ...linkMethodsOf(inner),
  });
  /**
   * Ends a satellite's link and supervisor. A master whose group is not confirmed gone is stopped again, STOP_RETRIES
   * times at most with a doubling wait, each logged (review R05: nobody retried before), in the background.
   */
  const stopSatellite = (satelliteId: string): { first: Promise<void>; all: Promise<boolean> } => {
    const already = stopping.get(satelliteId);
    if (already) return already;
    const supervisor = supervisors.get(satelliteId);
    let firstDone!: () => void;
    const first = new Promise<void>((resolve) => { firstDone = resolve; });
    const all = (async () => {
      try {
        await links.remove(satelliteId).catch((error: unknown) => log(`satellites: link ${satelliteId}: ${peerCleanLine(messageOf(error))}`));
        const gone = await supervisors.remove(satelliteId);
        if (!gone && supervisor) unconfirmed.set(supervisor.transport.alias, supervisor);
        firstDone();
        if (gone || !supervisor) return true;
        const tried = await stopAgain(satelliteId, supervisor);
        if (tried > 0 && unconfirmed.get(supervisor.transport.alias) === supervisor) unconfirmed.delete(supervisor.transport.alias);
        stopping.delete(satelliteId); // before the outcome is logged or seen
        if (tried > 0) log(`satellites: ${satelliteId}: the old ssh master is gone (try ${tried})`);
        else log(`satellites: ${satelliteId}: the old ssh master was still not confirmed gone after its tries; a new one waits until it is`);
        return tried > 0;
      } finally {
        stopping.delete(satelliteId); // before anyone awaiting this sees it end
        firstDone();
      }
    })().catch(() => false);
    const entry = { first, all, supervisor };
    stopping.set(satelliteId, entry);
    return entry;
  };
  /** The try that confirmed the master gone, or 0 when none did (STOP_RETRIES, or one last try once close() began). */
  const stopAgain = async (satelliteId: string, supervisor: SshSupervisor): Promise<number> => {
      for (let attempt = 1; attempt <= STOP_RETRIES; attempt++) {
        const wait = closing.signal.aborted ? 0 : STOP_RETRY_BASE_MS * 2 ** (attempt - 1);
        log(`satellites: ${satelliteId}: the old ssh master was not confirmed gone; stopping it again in ${wait} ms (${attempt}/${STOP_RETRIES})`);
        await clock.sleep(wait, closing.signal);
        if (await supervisor.stop().catch(() => false)) return attempt;
        if (closing.signal.aborted) break; // botlingd is stopping: one last try, then the next start checks the socket
      }
    return 0;
  };
  const linkIds = () => links.statuses().map((status) => status.satelliteId);
  const reconcileOnce = async (): Promise<void> => {
    if (closed) return;
    const on = switchSafe();
    const wanted = on ? registry.list().filter((satellite) => satellite.state !== "gone" && !satellite.corrupt) : [];
    const keep = new Set(wanted.map((satellite) => satellite.id));
    const going = [...new Set([...supervisors.ids(), ...linkIds()])].filter((id) => !keep.has(id));
    await Promise.all(going.map((id) => stopSatellite(id).first));
    for (const satellite of wanted) {
      // CS-02: the stops above awaited; the switch and the satellite are read again before each one starts.
      if (closed || !allowedFor(satellite.id)() || stopping.has(satellite.id)) continue;
      const id = satellite.id;
      const supervisor = supervisors.ensure(id, () => new SshSupervisor({
        transport: (hooks) => guarded(makeTransport(satellite.alias, hooks)),
        log, allowed: allowedFor(id),
        onState: (state) => { if (state.kind === "live") links.nudge(id); },
        ...(wiring.supervisor ?? {}),
      }));
      supervisor.start();
      const peerLink = wiring.peerLink;
      if (peerLink) links.ensure(id, () => peerLink(satellite, supervisor));
    }
  };
  let reconciling: Promise<void> = Promise.resolve();
  const reconcile = (): Promise<void> => {
    const next = reconciling.then(reconcileOnce).catch((error: unknown) => log(`satellites: reconcile: ${peerCleanLine(messageOf(error))}`));
    reconciling = next;
    return next;
  };
  const watch = () => {
    if (closed || watchStop) return;
    void reconcile();
    watchStop = clock.every(wiring.reconcileMs ?? RECONCILE_MS, () => { void reconcile(); });
  };
  const close = async (): Promise<boolean> => {
    // Read before any await (review R-wire): a stop that ends while the links close still counts, and a master still
    // being retried makes its own last try (it is not tried a second time below).
    const entries = [...stopping.values()];
    if (!closed) {
      closed = true;
      closing.abort();
      watchStop?.();
      watchStop = undefined;
      servers.close();
    }
    await reconciling;
    await links.close().catch((error: unknown) => log(`satellites: links: ${peerCleanLine(messageOf(error))}`));
    for (const entry of stopping.values()) if (!entries.includes(entry)) entries.push(entry);
    // Masters whose stop retries already ran out get one more try here.
    const retrying = new Set(entries.map((entry) => entry.supervisor));
    const left = [...unconfirmed].filter(([, supervisor]) => !retrying.has(supervisor));
    const [all, retried, leftGone] = await Promise.all([
      supervisors.close(),
      Promise.all(entries.map((entry) => entry.all)),
      Promise.all(left.map(async ([alias, supervisor]) => {
        const ok = await supervisor.stop().catch(() => false);
        if (ok && unconfirmed.get(alias) === supervisor) unconfirmed.delete(alias);
        return ok;
      })),
    ]);
    const gone = all && retried.every(Boolean) && leftGone.every(Boolean);
    if (!gone) log("satellites: stop: an ssh master's processes were not confirmed gone; the next start checks its control socket first");
    return gone;
  };

  const statusOf = (satelliteId: string): SatelliteStatusView => ({
    satelliteId,
    ssh: sshView(supervisors.get(satelliteId)?.state),
    link: linkView(links.get(satelliteId)?.status()),
  });
  const relay = new SatelliteContentRelay({
    // Review R-wire: the reconcile's own links (one per satellite) unless the wiring gives a reader (tests).
    link: (id) => (wiring.links ? wiring.links(id) : links.get(id)),
    // Set up, not corrupt, and the experimental switch on (`active`, read on every check).
    ready: (id) => registry.active().some((satellite) => satellite.id === id),
  });
  const answer = async (cmd: Command): Promise<unknown> => {
    switch (cmd.type) {
      case "satellites.list": {
        const satellites = registry.list();
        const ids = new Set(satellites.map((satellite) => satellite.id));
        return {
          satellites: satellites.map(satelliteView),
          runs: setupRuns.views().filter((run) => ids.has(run.satelliteId)),
          statuses: satellites.map((satellite) => statusOf(satellite.id)),
        };
      }
      case "satellites.add": {
        const added = changed({ satellite: satelliteView(await registry.add({ alias: cmd.alias, ...(cmd.name === undefined ? {} : { name: cmd.name }) })) });
        if (watchStop) void reconcile(); // wired (botlingd): its supervisor starts now, not at the next tick
        return added;
      }
      case "satellites.rename": return changed({ satellite: satelliteView(await registry.rename(cmd.satelliteId, cmd.name)) });
      case "satellites.setFolders": return { satellite: satelliteView(await registry.setFolders(cmd.satelliteId, cmd.folders)) };
      case "satellites.remove": {
        const satellite = satelliteView(await registry.remove(cmd.satelliteId));
        try { forgetSatellitePrompt(wiring.dataDir, cmd.satelliteId); } catch (error) { log(`satellites: ${cmd.satelliteId}: its machine prompt was kept: ${peerCleanLine(messageOf(error))}`); }
        // R12-wire: its runs end `gone` now (the registry already says so), before the link's stop is awaited.
        try { wiring.removed?.(cmd.satelliteId); } catch (error) { log(`satellites: ${cmd.satelliteId}: removed: ${peerCleanLine(messageOf(error))}`); }
        // Its link, master and retries end with it; a master not confirmed gone is stopped again in the background.
        await stopSatellite(cmd.satelliteId).first;
        setupRuns.forget(cmd.satelliteId);
        return changed({ satellite });
      }
      case "satellites.wake": return { told: await supervisors.wake("window") };
      case "satellites.aliases": {
        // Fail closed (CS-12): the ssh config is not read while the switch is off.
        if (!registry.switchOn()) throw new SatelliteRegistryError("forbidden", SWITCH_OFF);
        // The lister reads only `Host`/`Include`; a name ssh.ts would refuse is already left out there, and checked again.
        const all = (wiring.aliases ?? (() => listHostAliases()))();
        return { aliases: all.filter((alias) => typeof alias === "string" && SSH_ALIAS.test(alias)).slice(0, 500) };
      }
      case "satellites.setup": return { run: setupRuns.start(cmd.satelliteId) };
      case "satellites.retry": {
        // Fail closed (CS-12): no connection is retried while the switch is off, or for a removed or damaged satellite.
        const retryable = (): void => {
          if (!registry.switchOn()) throw new SatelliteRegistryError("forbidden", SWITCH_OFF);
          const satellite = registry.resolve(cmd.satelliteId);
          if (!satellite || satellite.state === "gone") throw new SatelliteRegistryError("not_found", "No such satellite.");
          if (satellite.corrupt) throw new SatelliteRegistryError("conflict", `${satellite.name || cmd.satelliteId}'s stored record is damaged; set its folders again first.`);
        };
        retryable();
        if (watchStop && !supervisors.get(cmd.satelliteId)) {
          await reconcile(); // none yet (switch just turned on): make it now
          retryable(); // CS-02: read again after the reconcile's await
        }
        const supervisor = supervisors.get(cmd.satelliteId);
        const link = links.get(cmd.satelliteId);
        // CS-02: removed or turned off during the supervisor's await: what that retry started is stopped again, and
        // the link is not retried.
        await supervisor?.retry();
        try { retryable(); } catch (error) { await supervisor?.stop(); throw error; }
        await link?.retry();
        try { retryable(); } catch (error) { await link?.stop(); await supervisor?.stop(); throw error; }
        return { retried: supervisor !== undefined || link !== undefined };
      }
      case "satellites.content.read": return relay.read(cmd);
      case "satellites.content.cancel": return { cancelled: relay.cancel(cmd.read) };
      default: throw new ContractError("not_found", `${cmd.type} is not a satellite command.`);
    }
  };
  return {
    registry,
    supervisors,
    setupRuns,
    relay,
    links,
    servers,
    reconcile,
    watch,
    close,
    run: async (cmd) => {
      try {
        return await answer(cmd);
      } catch (error) {
        if (error instanceof SatelliteRegistryError) throw new ContractError(CODES.get(error.code) ?? "conflict", error.message);
        throw error;
      }
    },
  };
}
