// The satellite registry wired to botlingd (design P, card R04): the `satellites.*` contract commands
// (contract/satellites.ts), which botlingd answers before the core (BotlingdEngine `serverRun`). Loaded on the first
// such command, so the entry files keep no new static import (startup-imports).
import { ContractError, type Command, type ErrorCode } from "../../contract";
import type { SatelliteView } from "../../contract/satellites";
import { readSettings, satellitesSwitchOn } from "../../core/settings";
import { Layout } from "../../core/store/workspace";
import type { Db, ServerStore } from "../store";
import { SatelliteRegistry, SatelliteRegistryError, type Satellite, type SatelliteErrorCode } from "./registry";
import { SatelliteContentRelay, type ReadLink } from "./content-relay";
import { SatelliteSupervisors } from "./supervisor";

export * from "./registry";
export { QUEUE_MAX, READ_TIMEOUT_MS, SatelliteContentRelay, type ContentReadCommand, type ReadLink } from "./content-relay";
export { SatelliteSupervisors, SshSupervisor } from "./supervisor";

export interface SatelliteWiring {
  dataDir: string;
  store: Pick<ServerStore, "submit">;
  reader: () => Db;
  /** The satellite's real path of a folder (over the app's SSH master); absent until the transport exists. */
  realFolder?: (alias: string, path: string) => Promise<string>;
  /** The satellite's data folder and `~/.ssh` as real paths there; absent until the transport exists. */
  protectedFolders?: (alias: string) => Promise<readonly string[]>;
  /** A satellite's live peer link (R09 `SatelliteLinks.get`); absent until links are wired: every read is refused. */
  links?: (satelliteId: string) => ReadLink | undefined;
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

const CODES: ReadonlyMap<SatelliteErrorCode, ErrorCode> = new Map<SatelliteErrorCode, ErrorCode>([
  ["forbidden", "forbidden"], ["invalid", "bad_request"], ["not_found", "not_found"], ["conflict", "conflict"], ["unavailable", "conflict"],
]);

export interface SatelliteCommands {
  readonly registry: SatelliteRegistry;
  /** One SSH supervisor per satellite (R05); `satellites.wake` checks their masters. */
  readonly supervisors: SatelliteSupervisors;
  /** Preview reads relayed to the satellites (R18). */
  readonly relay: SatelliteContentRelay;
  /** Answers one `satellites.*` command; a refusal is a ContractError (its code and text reach the window). */
  run(cmd: Command): Promise<unknown>;
}

export function satelliteCommands(wiring: SatelliteWiring): SatelliteCommands {
  const registry = satelliteRegistry(wiring);
  const supervisors = new SatelliteSupervisors();
  const relay = new SatelliteContentRelay({
    link: (id) => wiring.links?.(id),
    // Set up, not corrupt, and the experimental switch on (`active`, read on every check).
    ready: (id) => registry.active().some((satellite) => satellite.id === id),
  });
  const answer = async (cmd: Command): Promise<unknown> => {
    switch (cmd.type) {
      case "satellites.list": return { satellites: registry.list().map(satelliteView) };
      case "satellites.add": return { satellite: satelliteView(await registry.add({ alias: cmd.alias, ...(cmd.name === undefined ? {} : { name: cmd.name }) })) };
      case "satellites.rename": return { satellite: satelliteView(await registry.rename(cmd.satelliteId, cmd.name)) };
      case "satellites.setFolders": return { satellite: satelliteView(await registry.setFolders(cmd.satelliteId, cmd.folders)) };
      case "satellites.remove": {
        const satellite = satelliteView(await registry.remove(cmd.satelliteId));
        await supervisors.remove(cmd.satelliteId); // its master and retries end with it
        return { satellite };
      }
      case "satellites.wake": return { told: await supervisors.wake("window") };
      case "satellites.content.read": return relay.read(cmd);
      case "satellites.content.cancel": return { cancelled: relay.cancel(cmd.read) };
      default: throw new ContractError("not_found", `${cmd.type} is not a satellite command.`);
    }
  };
  return {
    registry,
    supervisors,
    relay,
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
