// SSH satellites (docs/remote-server-ssh.md, design P, card R04): the window's commands on the primary's satellite
// registry. Spread into BASE_COMMANDS (commands.ts) as WORKFLOW_COMMANDS is; scope `admin` (protocol/scopes.ts: the
// local window only); botlingd answers them itself (src/server/satellites), never the core. While the experimental
// switch (`experimentalSatellites`, views-settings.ts) is off, add / rename / set folders are refused; list and remove
// still work, so a satellite can always be taken away.
import { z } from "zod";
import { PEER_READ_MAX_BYTES, PeerFolderId, PeerRelativePath } from "./peer";

/**
 * A satellite's name, a folder's id or label, a satellite id: one plain word ("." and ".." fail, L-006). A name and a
 * label form a place, `<name>/<label>`, which never needs quoting.
 */
export const SATELLITE_KEY = /^[A-Za-z0-9_-]{1,64}$/;
/** An SSH `Host` alias the app may pass after `--` (design "SSH handling"; never starts with "-"). */
export const SSH_ALIAS = /^(?!-)[A-Za-z0-9._-]{1,255}$/;
export const SATELLITE_FOLDERS_MAX = 64;
export const SATELLITE_PATH_MAX_BYTES = 4_096;

export const SatelliteKey = z.string().regex(SATELLITE_KEY);
export const SshAlias = z.string().regex(SSH_ALIAS);

/** One allowed folder as the window asks for it: `id` keeps a folder's identity (omitted: the same label's id, or a new one). */
export const SatelliteFolderRequest = z.strictObject({
  id: SatelliteKey.optional(),
  label: SatelliteKey,
  /** An absolute path on the satellite; stored as its real path there. */
  path: z.string().min(1).max(SATELLITE_PATH_MAX_BYTES),
});
export type SatelliteFolderRequest = z.infer<typeof SatelliteFolderRequest>;

export const SatelliteState = z.enum(["setup", "ready", "gone"]);
export type SatelliteState = z.infer<typeof SatelliteState>;

/**
 * One preview read of a satellite folder (R18): the window chooses it per preview and names it again to cancel that
 * preview's reads. A path part, like every outside id.
 */
export const SatelliteReadId = z.string().regex(SATELLITE_KEY);
/** The most reads the primary has in flight to one satellite; more wait their turn (R18). */
export const SATELLITE_READS_IN_FLIGHT = 4;

export const SatelliteView = z.strictObject({
  id: SatelliteKey,
  alias: z.string(),
  name: z.string(),
  /** `setup`: added, not set up yet; `ready`: set up; `gone`: removed. */
  state: SatelliteState,
  folders: z.array(z.strictObject({ id: z.string(), label: z.string(), path: z.string() })).max(SATELLITE_FOLDERS_MAX),
  bundle: z.string().nullable(),
  addedAt: z.number(),
  setupAt: z.number().nullable(),
  /** The stored record did not parse: no folders are offered; remove it or set its folders again. */
  corrupt: z.literal(true).optional(),
});
export type SatelliteView = z.infer<typeof SatelliteView>;

export const SATELLITE_COMMANDS = [
  /** The satellites set up on this machine (removed ones left out). */
  z.strictObject({ type: z.literal("satellites.list") }),
  /** Adds the machine behind an SSH alias; `name` defaults to the alias when the alias is a plain word. */
  z.strictObject({ type: z.literal("satellites.add"), alias: SshAlias, name: SatelliteKey.optional() }),
  z.strictObject({ type: z.literal("satellites.rename"), satelliteId: SatelliteKey, name: SatelliteKey }),
  /** Replaces the allowed folders (each resolved to its real path on the satellite first). */
  z.strictObject({ type: z.literal("satellites.setFolders"), satelliteId: SatelliteKey, folders: z.array(SatelliteFolderRequest).max(SATELLITE_FOLDERS_MAX) }),
  /** Removes it (accepted with the switch off too); tasks that named it find it `gone`. */
  z.strictObject({ type: z.literal("satellites.remove"), satelliteId: SatelliteKey }),
  /** The window's `powerMonitor` resume (R05): every live SSH master is asked `-O check`; a dead one reconnects. */
  z.strictObject({ type: z.literal("satellites.wake") }),
  /**
   * Bytes of one file in a satellite's allowed folder, for a preview in this window (R18): relayed as
   * `peer.content.read`. A content id is only (satellite, folder id, relative path): no absolute path, no `..`.
   * The local window only (scope `admin`; the session refuses it from any other, `LOCAL_REQS`).
   */
  z.strictObject({
    type: z.literal("satellites.content.read"),
    satelliteId: SatelliteKey,
    folder: PeerFolderId,
    path: PeerRelativePath,
    offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    length: z.number().int().min(1).max(PEER_READ_MAX_BYTES),
    read: SatelliteReadId,
  }),
  /** Ends a preview's reads: the waiting ones are dropped and the in-flight ones free their slots now (R18). */
  z.strictObject({ type: z.literal("satellites.content.cancel"), read: SatelliteReadId }),
] as const;

type SatelliteCommandType = (typeof SATELLITE_COMMANDS)[number]["shape"]["type"]["value"];
/**
 * Every satellite command name. No plugin may be granted or send one (`CommandTypeEnum` excludes them; `grantAllows`
 * refuses `satellites.*` from any plugin): only the user, in this machine's own window, adds satellites and folders.
 */
export const SATELLITE_COMMAND_TYPES = SATELLITE_COMMANDS.map((schema) => schema.shape.type.value) as [SatelliteCommandType, ...SatelliteCommandType[]];
