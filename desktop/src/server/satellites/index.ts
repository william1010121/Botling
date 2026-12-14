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
import { SatelliteLinks, type PeerLinkStatus } from "./link";
import { SatelliteServers } from "./servers";
import { SatelliteSetupRuns, type SatelliteSetupRunner } from "./setup-runs";
import { listHostAliases } from "./ssh-hosts";
import { SatelliteSupervisors, type SupervisorState } from "./supervisor";

export * from "./registry";
export { QUEUE_MAX, READ_TIMEOUT_MS, SatelliteContentRelay, type ContentReadCommand, type ReadLink } from "./content-relay";
export { SatelliteSupervisors, SshSupervisor } from "./supervisor";
export { SatelliteServers, satelliteEntry, satelliteRow, SERVER_ROW_PREFIX } from "./servers";
export { SatelliteSetupRuns, type SatelliteSetupOutcome, type SatelliteSetupRunner } from "./setup-runs";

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
  /** The ssh config's `Host` aliases (default: ~/.ssh/config through listHostAliases). */
  aliases?: () => string[];
  /** A satellite's live peer link (R09 `SatelliteLinks.get`); absent until links are wired: every read is refused. */
  links?: (satelliteId: string) => ReadLink | undefined;
  /**
   * R15: this server's own table stream (`srv:<self>`) and the feed to tell when `server:` rows were written. Absent:
   * no rows are kept (entries for `welcome` still are).
   */
  ownTable?: { stream: string; rowsWritten(): void };
  log?: (line: string) => void;
}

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
const SWITCH_OFF = "SSH satellites are turned off (Settings → Developer).";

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
  /** Stops the rows' poll (botlingd stop). */
  close(): void;
  /** Answers one `satellites.*` command; a refusal is a ContractError (its code and text reach the window). */
  run(cmd: Command): Promise<unknown>;
}

export function satelliteCommands(wiring: SatelliteWiring): SatelliteCommands {
  const registry = satelliteRegistry(wiring);
  const supervisors = new SatelliteSupervisors();
  const log = wiring.log ?? (() => undefined);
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
  const setupRuns = new SatelliteSetupRuns({
    registry, switchOn, now: () => Date.now(), log,
    // A run that recorded a set-up satellite changes its `server:` row too.
    recorded: () => { changed(undefined); },
    ...(wiring.setupRunner ? { runner: wiring.setupRunner } : {}),
    ...(wiring.bundleVersion ? { bundleVersion: wiring.bundleVersion } : {}),
  });
  const statusOf = (satelliteId: string): SatelliteStatusView => ({
    satelliteId,
    ssh: sshView(supervisors.get(satelliteId)?.state),
    link: linkView(links.get(satelliteId)?.status()),
  });
  const relay = new SatelliteContentRelay({
    // Still `wiring.links` (R-wire passes `links.get` here); R15's `links` above is not given to the relay yet.
    link: (id) => wiring.links?.(id),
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
      case "satellites.add": return changed({ satellite: satelliteView(await registry.add({ alias: cmd.alias, ...(cmd.name === undefined ? {} : { name: cmd.name }) })) });
      case "satellites.rename": return changed({ satellite: satelliteView(await registry.rename(cmd.satelliteId, cmd.name)) });
      case "satellites.setFolders": return { satellite: satelliteView(await registry.setFolders(cmd.satelliteId, cmd.folders)) };
      case "satellites.remove": {
        const satellite = satelliteView(await registry.remove(cmd.satelliteId));
        await supervisors.remove(cmd.satelliteId); // its master and retries end with it
        await links.remove(cmd.satelliteId);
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
    close: () => servers.close(),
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
