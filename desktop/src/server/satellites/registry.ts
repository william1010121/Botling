// The primary's satellite registry (docs/remote-server-ssh.md, design P, card R04): which of the user's Linux machines
// are satellites, by their SSH alias, the name the user gave each, and each one's allowed folders (the structural limit:
// a satellite worker runs only in one of them). Kept in server.db's `satellites` table (migration v19), written only
// through the store's writer, so every change is one transaction (atomic, flushed: the table is in DURABLE_TABLES).
//
// Rules this file holds:
// - While the experimental switch is off, add / rename / set folders / record setup are refused, and `active()` offers
//   nothing; list and remove still work, so a satellite can always be taken away. Each write reads the switch again
//   inside its transaction, after every `await` (CS-02): turned off while a folder is being resolved, the write stops.
// - The name, folder ids and labels and satellite ids pass SATELLITE_KEY ("." and ".." fail, L-006); a name and a label
//   form a place `<name>/<label>` that never needs quoting (L-004). Names are unique on this primary (without regard to
//   case), labels within a satellite. The alias is an SSH alias (no leading "-").
// - Paths are stored as the satellite's real paths: `host.realFolder` resolves each one on the satellite; its answer is
//   checked again here (absolute, normalized, not "/", no control characters). A folder that is, contains or lies
//   inside the satellite's data folder or `~/.ssh` (`host.protectedFolders`, real paths there) is refused.
// - This list is the setup intent: the satellite's own copy is the one enforced, and the places offered come from its
//   peer `welcome` (R09/R13).
// - Keys from data go through Maps (CS-01): `constructor` and `__proto__` are ordinary labels.
// - A row that does not parse (corrupt JSON, an unknown state) is shown as `corrupt` and never offered as a place; the
//   user can remove it or set its folders again.
// - Removing a satellite keeps its row as `gone` (with its folders), so a task that names it still resolves and ends
//   `gone` instead of pointing at nothing.
import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import { z } from "zod";
import {
  SATELLITE_FOLDERS_MAX, SATELLITE_KEY, SATELLITE_PATH_MAX_BYTES, SatelliteFolderRequest, SSH_ALIAS, type SatelliteState,
} from "../../contract/satellites";
import type { Db, SqlRow } from "../store";

export { SATELLITE_KEY, SSH_ALIAS, type SatelliteState };
/** A folder id or label, a satellite's name or id (L-006: a path part and a place part; "." and ".." fail). */
export const FOLDER_KEY = SATELLITE_KEY;
const SATELLITE_ID = SATELLITE_KEY;
const SATELLITE_NAME = SATELLITE_KEY;
/** The installed bundle as the satellite reports it (`<package version>+<bundle sha256>`). */
export const BUNDLE_ID = /^[0-9A-Za-z.+-]{1,200}$/;
export const MAX_FOLDERS = SATELLITE_FOLDERS_MAX;
/** `welcome.servers` holds at most 64 entries, this machine included. */
export const MAX_SATELLITES = 63;
export const MAX_PATH_BYTES = SATELLITE_PATH_MAX_BYTES;

export interface SatelliteFolder {
  readonly id: string;
  readonly label: string;
  /** The satellite's real path (absolute, POSIX). */
  readonly path: string;
}

export interface Satellite {
  readonly id: string;
  readonly alias: string;
  readonly name: string;
  readonly folders: readonly SatelliteFolder[];
  readonly bundle: string | null;
  /** `setup`: added, not set up yet; `ready`: set up; `gone`: removed (kept so tasks that name it resolve). */
  readonly state: SatelliteState;
  readonly addedAt: number;
  readonly setupAt: number | null;
  readonly removedAt: number | null;
  /** The stored row did not parse: no folders are offered, and its state reads as stored only when that was `gone`. */
  readonly corrupt?: true;
}

/** A folder the window asks for: `id` keeps a folder's identity (omitted: the id of the same label, or a new one). */
export interface FolderRequest {
  readonly id?: string;
  readonly label: string;
  readonly path: string;
}

export type SatelliteErrorCode = "forbidden" | "invalid" | "not_found" | "conflict" | "unavailable";

export class SatelliteRegistryError extends Error {
  constructor(readonly code: SatelliteErrorCode, message: string) {
    super(message);
    this.name = "SatelliteRegistryError";
  }
}

/** What the registry needs from botlingd (S4: never `Core`). */
export interface SatelliteRegistryHost {
  /** Runs `command` inside one server.db write transaction (the store's writer). */
  submit<T>(command: (tx: Db) => T): Promise<T>;
  /** A read connection on server.db (called each time, so a restore's new connection is seen). */
  reader(): Db;
  /** The experimental switch as it is now (read each call; a missing or unreadable setting is off). */
  switchOn(): boolean;
  /** The folder's real path on the satellite `alias`; throws when it is missing or not a folder. */
  realFolder(alias: string, path: string): Promise<string>;
  /** Real paths on the satellite no allowed folder may be, contain or lie inside: its data folder and `~/.ssh`. */
  protectedFolders(alias: string): Promise<readonly string[]>;
  now(): number;
}

const SWITCH_OFF = "SSH satellites are an experimental feature that is turned off (Settings → Experimental).";
const BAD_ALIAS = "The SSH alias may use letters, digits, \".\", \"_\" and \"-\", and may not start with \"-\".";
const BAD_NAME = "The name is one word of letters, digits, \"_\" and \"-\" (1 to 64).";
const BAD_LABEL = "A folder label uses letters, digits, \"_\" and \"-\" (1 to 64).";
const BAD_FOLDER_ID = "A folder id uses letters, digits, \"_\" and \"-\" (1 to 64).";

const StoredFolders = z.array(z.strictObject({
  id: z.string().regex(FOLDER_KEY),
  label: z.string().regex(FOLDER_KEY),
  path: z.string().refine((path) => checkRealPath(path) === null),
})).max(MAX_FOLDERS);

const STATES: ReadonlySet<string> = new Set<SatelliteState>(["setup", "ready", "gone"]);

/** null when `path` is acceptable as a stored real path, else why not. */
export function checkRealPath(path: string): string | null {
  if (typeof path !== "string" || !path) return "is empty";
  if (Buffer.byteLength(path) > MAX_PATH_BYTES) return `is longer than ${MAX_PATH_BYTES} bytes`;
  if (/[\u0000-\u001f\u007f]/.test(path)) return "has a control character";
  if (!posix.isAbsolute(path)) return "is not an absolute path";
  if (path !== "/" && path.endsWith("/")) return "ends with /";
  if (posix.normalize(path) !== path) return "is not normalized";
  if (path === "/") return "is the whole disk";
  return null;
}

const text = (value: unknown) => (typeof value === "string" ? value : "");
const num = (value: unknown) => (typeof value === "number" || typeof value === "bigint" ? Number(value) : null);

/** One stored row as a Satellite; a row that does not parse is marked `corrupt` (fail closed: no folders). */
function fromRow(row: SqlRow): Satellite {
  const storedState = text(row.state);
  let folders: SatelliteFolder[] | null = null;
  try {
    const parsed = StoredFolders.safeParse(JSON.parse(text(row.folders)));
    if (parsed.success && uniqueFolders(parsed.data) === null) folders = parsed.data;
  } catch {
    folders = null;
  }
  const base = {
    id: text(row.id), alias: text(row.alias), name: text(row.name),
    bundle: BUNDLE_ID.test(text(row.bundle)) ? text(row.bundle) : null,
    addedAt: num(row.addedAt) ?? 0, setupAt: num(row.setupAt), removedAt: num(row.removedAt),
  };
  const fieldsOk = SATELLITE_ID.test(base.id) && SSH_ALIAS.test(base.alias) && SATELLITE_NAME.test(base.name);
  if (folders === null || !STATES.has(storedState) || !fieldsOk) {
    return { ...base, folders: [], state: storedState === "gone" ? "gone" : "setup", corrupt: true };
  }
  return { ...base, folders, state: storedState as SatelliteState };
}

/** null when ids and labels (labels without regard to case: a place is typed by hand) are unique, else the clash. */
function uniqueFolders(folders: readonly { id: string; label: string }[]): string | null {
  const ids = new Set<string>();
  const labels = new Set<string>();
  for (const folder of folders) {
    if (ids.has(folder.id)) return `folder id "${folder.id}" is used twice`;
    const label = folder.label.toLowerCase();
    if (labels.has(label)) return `folder label "${folder.label}" is used twice`;
    ids.add(folder.id);
    labels.add(label);
  }
  return null;
}

/** `a` and `b` are the same folder, or one lies inside the other (both real, normalized absolute paths). */
export function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

const newId = (prefix: string) => `${prefix}${randomBytes(8).toString("hex")}`;

export class SatelliteRegistry {
  constructor(private readonly host: SatelliteRegistryHost) {}

  /** Refuses while the switch is off (every entry point, and again inside each write transaction). */
  private requireOn(): void {
    let on = false;
    try { on = this.host.switchOn() === true; } catch { on = false; }
    if (!on) throw new SatelliteRegistryError("forbidden", SWITCH_OFF);
  }

  private static rowOf(db: Db, id: string): SqlRow | undefined {
    return db.prepare("SELECT * FROM satellites WHERE id = ?").get(id);
  }

  /** The satellites the user has (not removed), corrupt rows included so they can be removed; also with the switch off. */
  list(): Satellite[] {
    return this.host.reader().prepare("SELECT * FROM satellites WHERE state <> 'gone' ORDER BY addedAt, id").all().map(fromRow);
  }

  /** Every satellite row, removed ones (`gone`) and corrupt ones included, read on `db` (a write transaction) or the reader. */
  all(db: Db = this.host.reader()): Satellite[] {
    return db.prepare("SELECT * FROM satellites ORDER BY addedAt, id").all().map(fromRow);
  }

  /** The experimental switch as it is now; a failing read is off (fail closed). */
  switchOn(): boolean {
    try { return this.host.switchOn() === true; } catch { return false; }
  }

  /** Set-up satellites that can take work now: none while the switch is off; corrupt rows never. */
  active(): Satellite[] {
    try { if (this.host.switchOn() !== true) return []; } catch { return []; }
    return this.host.reader().prepare("SELECT * FROM satellites WHERE state = 'ready' ORDER BY addedAt, id").all()
      .map(fromRow).filter((satellite) => !satellite.corrupt && satellite.state === "ready");
  }

  /**
   * Any satellite by id, a removed one included (state `gone`): how a pending task finds what it named. null for an
   * id that is not one (or never was).
   */
  resolve(id: string): Satellite | null {
    if (typeof id !== "string" || !SATELLITE_ID.test(id)) return null;
    const row = SatelliteRegistry.rowOf(this.host.reader(), id);
    return row ? fromRow(row) : null;
  }

  async add(input: { alias: string; name?: string }): Promise<Satellite> {
    this.requireOn();
    const alias = input.alias;
    if (typeof alias !== "string" || !SSH_ALIAS.test(alias)) throw new SatelliteRegistryError("invalid", BAD_ALIAS);
    const name = input.name ?? alias;
    if (typeof name !== "string" || !SATELLITE_NAME.test(name)) {
      throw new SatelliteRegistryError("invalid", input.name === undefined ? `"${alias}" is not a plain word: give the satellite a name.` : BAD_NAME);
    }
    const id = newId("s");
    return this.host.submit((tx) => {
      this.requireOn();
      const live = tx.prepare("SELECT alias, name FROM satellites WHERE state <> 'gone'").all();
      if (live.length >= MAX_SATELLITES) throw new SatelliteRegistryError("conflict", `At most ${MAX_SATELLITES} satellites.`);
      if (live.some((row) => row.alias === alias)) throw new SatelliteRegistryError("conflict", `"${alias}" is already a satellite.`);
      if (live.some((row) => text(row.name).toLowerCase() === name.toLowerCase())) throw new SatelliteRegistryError("conflict", `Another satellite is already called "${name}".`);
      tx.prepare("INSERT INTO satellites (id, alias, name, folders, bundle, state, addedAt, setupAt, removedAt) VALUES (?, ?, ?, '[]', NULL, 'setup', ?, NULL, NULL)")
        .run(id, alias, name, this.host.now());
      return fromRow(SatelliteRegistry.rowOf(tx, id)!);
    });
  }

  async rename(id: string, name: string): Promise<Satellite> {
    this.requireOn();
    if (typeof name !== "string" || !SATELLITE_NAME.test(name)) throw new SatelliteRegistryError("invalid", BAD_NAME);
    return this.host.submit((tx) => {
      this.requireOn();
      this.liveRow(tx, id);
      const clash = tx.prepare("SELECT 1 FROM satellites WHERE state <> 'gone' AND id <> ? AND lower(name) = lower(?)").get(id, name);
      if (clash) throw new SatelliteRegistryError("conflict", `Another satellite is already called "${name}".`);
      tx.prepare("UPDATE satellites SET name = ? WHERE id = ?").run(name, id);
      return fromRow(SatelliteRegistry.rowOf(tx, id)!);
    });
  }

  /**
   * Replaces the allowed folders. Each path is resolved to its real path on the satellite first; the write then checks
   * the switch and that the satellite is still the same live one (CS-02), so a removal or a switch turned off while a
   * path was being resolved wins.
   */
  async setFolders(id: string, requested: readonly FolderRequest[]): Promise<Satellite> {
    this.requireOn();
    if (!Array.isArray(requested) || requested.length > MAX_FOLDERS) throw new SatelliteRegistryError("invalid", `At most ${MAX_FOLDERS} folders.`);
    for (const folder of requested) {
      const checked = SatelliteFolderRequest.safeParse(folder);
      if (!checked.success) throw new SatelliteRegistryError("invalid", FOLDER_KEY.test(String(folder?.label)) ? BAD_FOLDER_ID : BAD_LABEL);
      // Checked before anything runs on the satellite: the path goes to its `realpath` over SSH (no control characters).
      if (Buffer.byteLength(checked.data.path) > MAX_PATH_BYTES || !posix.isAbsolute(checked.data.path) || /[\u0000-\u001f\u007f]/.test(checked.data.path)) {
        throw new SatelliteRegistryError("invalid", `The folder "${checked.data.label}" needs an absolute path on the satellite, without control characters.`);
      }
    }
    const before = fromRow(this.liveRow(this.host.reader(), id));
    // A damaged row's alias is not trusted as an ssh argument: such a satellite is removed and added again.
    if (!SSH_ALIAS.test(before.alias) || !SATELLITE_NAME.test(before.name)) throw new SatelliteRegistryError("conflict", "This satellite's stored record is damaged; remove it and add it again.");
    // Same label, same id: a folder keeps its identity across edits, so a task that names it still finds it.
    const idsByLabel = new Map(before.folders.map((folder) => [folder.label.toLowerCase(), folder.id]));
    const guarded = await this.protectedOf(before);
    const folders: SatelliteFolder[] = [];
    for (const folder of requested) {
      let real: string;
      try {
        real = await this.host.realFolder(before.alias, folder.path);
      } catch (error) {
        if (error instanceof SatelliteRegistryError) throw error;
        throw new SatelliteRegistryError("invalid", `The folder "${folder.label}" could not be found on ${before.name}.`);
      }
      const bad = checkRealPath(real);
      if (bad !== null) throw new SatelliteRegistryError("invalid", `The folder "${folder.label}" on ${before.name} ${bad === "is the whole disk" ? bad : "did not resolve to a real folder path"}.`);
      if (guarded.some((path) => overlaps(path, real))) {
        throw new SatelliteRegistryError("invalid", `The folder "${folder.label}" is, holds or lies inside ${before.name}'s Botling data folder or ~/.ssh.`);
      }
      folders.push({ id: folder.id ?? idsByLabel.get(folder.label.toLowerCase()) ?? newId("f"), label: folder.label, path: real });
    }
    const clash = uniqueFolders(folders);
    if (clash) throw new SatelliteRegistryError("invalid", `The ${clash}.`);
    const paths = new Set<string>();
    for (const folder of folders) {
      if (paths.has(folder.path)) throw new SatelliteRegistryError("invalid", `The folder "${folder.label}" is the same folder as another one.`);
      paths.add(folder.path);
    }
    return this.host.submit((tx) => {
      this.requireOn();
      const row = this.liveRow(tx, id);
      if (row.alias !== before.alias) throw new SatelliteRegistryError("conflict", "The satellite changed while its folders were checked; try again.");
      tx.prepare("UPDATE satellites SET folders = ? WHERE id = ?").run(JSON.stringify(folders), id);
      return fromRow(SatelliteRegistry.rowOf(tx, id)!);
    });
  }

  /** The satellite's data folder and `~/.ssh` as real paths there; a lookup that fails or answers nonsense refuses. */
  private async protectedOf(satellite: Satellite): Promise<string[]> {
    let answer: readonly string[];
    try {
      answer = await this.host.protectedFolders(satellite.alias);
    } catch (error) {
      if (error instanceof SatelliteRegistryError) throw error;
      throw new SatelliteRegistryError("unavailable", `${satellite.name}'s Botling data folder and ~/.ssh could not be looked up.`);
    }
    if (!Array.isArray(answer) || answer.length === 0 || answer.some((path) => typeof path !== "string" || checkRealPath(path) !== null)) {
      throw new SatelliteRegistryError("unavailable", `${satellite.name}'s Botling data folder and ~/.ssh could not be looked up.`);
    }
    return [...answer];
  }

  /** Marks the satellite set up with the bundle it now runs (the installer, after its health check). */
  async recordSetup(id: string, bundle: string): Promise<Satellite> {
    this.requireOn();
    if (typeof bundle !== "string" || !BUNDLE_ID.test(bundle)) throw new SatelliteRegistryError("invalid", "Not a bundle id.");
    return this.host.submit((tx) => {
      this.requireOn();
      const satellite = fromRow(this.liveRow(tx, id));
      if (satellite.corrupt) throw new SatelliteRegistryError("conflict", `${satellite.name || id}'s stored record is damaged; set its folders again first.`);
      tx.prepare("UPDATE satellites SET bundle = ?, state = 'ready', setupAt = ? WHERE id = ?").run(bundle, this.host.now(), id);
      return fromRow(SatelliteRegistry.rowOf(tx, id)!);
    });
  }

  /**
   * Removes a satellite: its row stays as `gone` (with its folders), so a pending task that names it resolves and
   * ends `gone`. The same alias can be added again afterwards (as a new satellite with a new id). Accepted with the
   * switch off, so a satellite can always be taken away.
   */
  async remove(id: string): Promise<Satellite> {
    return this.host.submit((tx) => {
      this.liveRow(tx, id);
      tx.prepare("UPDATE satellites SET state = 'gone', removedAt = ? WHERE id = ?").run(this.host.now(), id);
      return fromRow(SatelliteRegistry.rowOf(tx, id)!);
    });
  }

  /** The stored row of a satellite that is not removed; refuses an id that is not one. */
  private liveRow(db: Db, id: string): SqlRow {
    if (typeof id !== "string" || !SATELLITE_ID.test(id)) throw new SatelliteRegistryError("invalid", "Not a satellite id.");
    const row = SatelliteRegistry.rowOf(db, id);
    if (!row || row.state === "gone") throw new SatelliteRegistryError("not_found", "No such satellite.");
    return row;
  }
}
