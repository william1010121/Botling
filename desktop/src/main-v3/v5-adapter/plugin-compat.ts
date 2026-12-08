// v3 built-in plugins' web parts on the Core v5 window (plan §4.6, §7, Phase 4): the chat page's web parts (`plugins.web`),
// their stylesheets and fonts (`plugins.file`), and their views' frames (`plugins.panel`) are served here from the build's
// `builtin-plugins` folder, read the way v3's core reads them (core/plugins/manifest.ts `readManifest`, the contribution
// list, `viewSurfaces` / `commandSurfaces`, registry.ts's web-file rules), so the views a manifest declares (a main tab,
// a chat header popover, a Settings page, a bottom panel …) land in v3's existing slots with no renderer change.
// Every file is read safely: no link anywhere below the plugin folder (each folder on the way is lstat'ed, the file
// itself opened with O_NOFOLLOW | O_NONBLOCK and checked on the open descriptor; once it is open, every folder on the way
// must still be the one lstat saw and its real path must lie inside the plugin folder's), a size cap per kind, and the
// plugin folder must still be the one first seen once the read is done.
// The desktop plugin host handles supported program parts before these commands reach this module. The other
// host-only requests answer `forbidden`; a plugin with no
// program part answers `not_found`. The one exception is by capability: a built-in that declares the `routines` permission
// (what v3's Plugin API asks before `routines.list` / `routines.change`) has its frame's `list` / `change` answered by the
// adapter's own routines commands (`route`), as its program part would have forwarded them. A web part that throws in the page (`plugins.failed`) is not served again until the
// window restarts, and its row says why.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync, type Stats } from "node:fs";
import { extname, join, posix, sep } from "node:path";
import { z } from "zod";
import { BotId, type Command, type PluginsView, type WebPluginSpecView } from "../../contract";
import { PluginName } from "../../contract/views-settings";
import { commandSurfaces } from "../../core/plugins/commands";
import { ofKind, type Contribution, type FolderView } from "../../core/plugins/contributions";
import { readManifest, type JSONValue } from "../../core/plugins/manifest";
import { viewSurfaces } from "../../core/plugins/views";
import { errorText } from "../../core/error-text";
import { fail, ok, type Answer } from "./answer";
import type { BuiltinScan } from "./plugins-bridge";
import type { InstalledPlugins } from "./installed-plugins";

/** Caps: a manifest or another text file a manifest names, a web part (the contract's `source` cap), a stylesheet's file. */
export const MANIFEST_BYTES = 256 * 1024;
export const WEB_BYTES = 5_000_000;
export const FILE_BYTES = 4 * 1024 * 1024;

/** What a stylesheet may bring along (as v3's registry.ts `WEB_FILE_TYPES`, which it does not export). */
const FILE_TYPES = new Map<string, string>([
  [".css", "text/css; charset=utf-8"], [".woff2", "font/woff2"], [".woff", "font/woff"], [".ttf", "font/ttf"], [".otf", "font/otf"],
  [".svg", "image/svg+xml"], [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".gif", "image/gif"], [".webp", "image/webp"],
]);

const HOST_ONLY = (name: string, what: string) =>
  `${what}: host-only API of ${JSON.stringify(name)}. Its program part needs the v3-compatible plugin host, and this operation is unavailable on Core v5.`;
const NO_HOST = (name: string, what: string) => `${what}: ${JSON.stringify(name)} has no program part to answer it.`;
export const HOST_ONLY_FAILURE = "Its web part runs in this window, but its program part needs the v3-compatible plugin host, which Core v5 does not run: its host-only calls answer an error.";
export const HOST_CALLS_NOTE = "v3 web part: served in this window; calls to its v3 program part answer an error (Core v5's counterpart runs the rest).";
export const ROUTED_NOTE = "v3 web part: served in this window; its routines calls are answered by Core v5's routines, any other call to its v3 program part answers an error.";

const clip = (text: string, max: number): string => text.slice(0, max);
const sameNode = (a: { dev: number; ino: number }, b: { dev: number; ino: number }) => a.dev === b.dev && a.ino === b.ino;

/**
 * A path a manifest or the page names, as "/"-separated parts inside the plugin folder; null when it is absolute, climbs
 * out, names a dot-file or folder, or carries a backslash or a NUL.
 */
export function insideParts(path: string): string[] | null {
  if (!path || path.length > 1_000 || /[\\\u0000]/.test(path) || path.startsWith("/")) return null;
  const parts = posix.normalize(path).split("/").filter((part) => part !== "" && part !== ".");
  if (!parts.length || parts.some((part) => part.startsWith("."))) return null;
  return parts;
}

type Opened = { ok: true; path: string; size: number; bytes: Buffer | null } | { ok: false; problem: string };

/**
 * A regular file inside `root` (the plugin folder), with no link on the way: `root` itself and every folder below it are
 * lstat'ed (a link is refused, never followed), the file is opened with O_NOFOLLOW | O_NONBLOCK (a FIFO never blocks the
 * open) and checked on the descriptor (a regular file, the node lstat saw, at most `max` bytes). Then, before a byte is
 * read, every folder on the way must still be the node first seen (one swapped for a link in between is caught) and the
 * file's real path must lie inside `root`'s and be the open node; `root` must be the same folder once it is read.
 * `read: false` checks and closes it (the caller is told its path).
 */
export function openInside(root: string, parts: readonly string[], max: number, read = true): Opened {
  let rootBefore: Stats;
  try { rootBefore = lstatSync(root); } catch (error) { return { ok: false, problem: `The plugin folder cannot be read (${errorText(error)}).` }; }
  if (!rootBefore.isDirectory()) return { ok: false, problem: "The plugin folder is a link or not a folder; it is not read." };
  let path = root;
  const folders: { path: string; stat: Stats }[] = [];
  for (const part of parts.slice(0, -1)) {
    path = join(path, part);
    let folder: Stats;
    try { folder = lstatSync(path); } catch (error) { return { ok: false, problem: `${parts.join("/")} cannot be read (${errorText(error)}).` }; }
    if (!folder.isDirectory()) return { ok: false, problem: `${parts.join("/")}: a folder on its way is a link or not a folder; it is not read.` };
    folders.push({ path, stat: folder });
  }
  path = join(path, parts[parts.length - 1]!);
  const name = parts.join("/");
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0)); } catch (error) {
    return { ok: false, problem: `${name} cannot be opened (it may be a link) (${errorText(error)}).` };
  }
  let bytes: Buffer | null = null;
  let size: number;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { ok: false, problem: `${name} is not a regular file.` };
    if (stat.size > max) return { ok: false, problem: `${name} is larger than ${max} bytes.` };
    let seen: Stats;
    try { seen = lstatSync(path); } catch (error) { return { ok: false, problem: `${name} changed while it was read (${errorText(error)}).` }; }
    if (!sameNode(stat, seen)) return { ok: false, problem: `${name} changed while it was read; it is not used.` };
    const moved = stayedInside(root, rootBefore, folders, path, stat);
    if (moved) return { ok: false, problem: `${name}: ${moved}` };
    size = stat.size;
    if (read) {
      // One byte past the cap tells a file that grew after fstat.
      const buffer = Buffer.alloc(max + 1);
      let length = 0;
      for (;;) {
        const got = readSync(fd, buffer, length, buffer.length - length, null);
        if (got === 0) break;
        length += got;
        if (length > max) return { ok: false, problem: `${name} is larger than ${max} bytes.` };
      }
      bytes = buffer.subarray(0, length);
    }
  } catch (error) {
    return { ok: false, problem: `${name} cannot be read (${errorText(error)}).` };
  } finally {
    closeSync(fd);
  }
  let rootAfter: Stats;
  try { rootAfter = lstatSync(root); } catch (error) { return { ok: false, problem: `The plugin folder changed while it was read (${errorText(error)}).` }; }
  if (!rootAfter.isDirectory() || !sameNode(rootBefore, rootAfter)) return { ok: false, problem: "The plugin folder changed while it was read; it is not used." };
  return { ok: true, path, size, bytes };
}

/**
 * After the open: why the file may no longer be the one inside `root` (a folder on the way is not the node lstat saw, the
 * real path of the file is outside `root`'s, or it is not the open node); null when it is.
 */
function stayedInside(root: string, rootStat: Stats, folders: readonly { path: string; stat: Stats }[], path: string, opened: Stats): string | null {
  try {
    for (const folder of folders) {
      const now = lstatSync(folder.path);
      if (!now.isDirectory() || !sameNode(folder.stat, now)) return "a folder on its way changed while it was opened; it is not read.";
    }
    const realRoot = realpathSync.native(root);
    if (!sameNode(rootStat, lstatSync(realRoot))) return "the plugin folder changed while it was opened; it is not read.";
    const real = realpathSync.native(path);
    if (!real.startsWith(realRoot + sep) || !sameNode(opened, lstatSync(real))) return "its real path is not inside the plugin folder; it is not read.";
    return null;
  } catch (error) {
    return `it changed while it was opened (${errorText(error)}).`;
  }
}

/** True when every part of `parts` below `root` is a folder (the last may be `last`), none a link. */
function plainPath(root: string, parts: readonly string[], last: (stat: Stats) => boolean): boolean {
  let path = root;
  try {
    if (!lstatSync(root).isDirectory()) return false;
    for (const [index, part] of parts.entries()) {
      path = join(path, part);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) return false;
      if (index < parts.length - 1 ? !stat.isDirectory() : !last(stat)) return false;
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return false;
    throw error;
  }
}

/** The plugin folder as core's `readManifest` sees it, through the same link-free reads (a link reads as absent). */
export function safeFolder(root: string): FolderView {
  return {
    exists: (path) => {
      const parts = insideParts(path);
      try { return parts !== null && plainPath(root, parts, () => true); } catch { return false; }
    },
    read: (path) => {
      const parts = insideParts(path);
      const opened = parts ? openInside(root, parts, MANIFEST_BYTES) : null;
      return opened?.ok && opened.bytes ? opened.bytes.toString("utf8") : null;
    },
    list: (path) => {
      const parts = path === "" || path === "." ? [] : insideParts(path);
      if (parts === null) return [];
      try { return plainPath(root, parts, (stat) => stat.isDirectory()) ? readdirSync(join(root, ...parts)).sort() : []; } catch { return []; }
    },
  };
}

/** One v3 built-in as this window serves it. */
export interface CompatPlugin {
  name: string;
  version: string;
  host: string | null;
  hasHost: boolean;
  /** What its manifest asks to do (`ccb.permissions`). */
  permissions: string[];
  /** Its web part's parts inside the folder; null: none. */
  web: string[] | null;
  /** Its stylesheets as the manifest names them (each inside the folder). */
  styles: string[];
  settings: Record<string, JSONValue>;
  commands: { id: string; title: string; key?: string }[];
  contributions: Contribution[];
}

/** One plugin's manifest read through `safeFolder`, or why it cannot be served. */
export function readCompatPlugin(dir: string, name: string): CompatPlugin | string {
  if (!PluginName.safeParse(name).success) return "Not a plugin name the window can serve.";
  const root = join(dir, name);
  const opened = openInside(root, ["package.json"], MANIFEST_BYTES);
  if (!opened.ok) return opened.problem;
  let raw: unknown;
  try { raw = JSON.parse(opened.bytes!.toString("utf8")); } catch (error) { return `Its package.json is not JSON (${errorText(error)}).`; }
  const read = readManifest(raw, safeFolder(root));
  if (read.problems.length) return clip(`Its manifest has problems: ${read.problems.slice(0, 5).join(" ")}`, 2_000);
  if (read.name !== name) return `Its package.json names ${JSON.stringify(read.name)}, not its folder.`;
  const web = read.chat === undefined ? null : insideParts(read.chat);
  if (read.chat !== undefined && web === null) return `Its web part ${JSON.stringify(read.chat)} is not a path inside its folder.`;
  const styles = read.styles.filter((style) => insideParts(style) !== null).slice(0, 20);
  const contributions = read.contributions.filter((entry) => entry.plugin === name);
  const settings: CompatPlugin["settings"] = {};
  for (const entry of ofKind(contributions, "setting")) if (!entry.setting.secret) settings[entry.key] = entry.setting.default ?? null;
  const keys = new Map<string, string>();
  for (const entry of ofKind(contributions, "keybinding")) if (!keys.has(entry.command) && entry.key.length <= 40) keys.set(entry.command, entry.key);
  const commands = ofKind(contributions, "command").slice(0, 100).map((command) => {
    const key = keys.get(command.id);
    return { id: clip(command.id, 200), title: clip(command.title, 200), ...(key ? { key } : {}) };
  });
  return {
    name, version: clip(read.version, 100), host: read.main ?? null, hasHost: read.main !== undefined, permissions: read.capabilities.slice(0, 20), web, styles, settings, commands, contributions,
  };
}

/** What `pluginsView` adds to a v3 built-in's row when this window serves its web part. */
export interface CompatRow {
  /** Its web part is served (the page runs it, its views open). */
  served: boolean;
  /** Why it is not (unreadable, a link, too large, failed in the page); null when served. */
  problem: string | null;
  hasHost: boolean;
  /** Its program part's calls are answered here instead (`route`): the note its row carries; null: they are not. */
  routed: string | null;
  approval?: Pick<import("../../contract").PluginView, "grant" | "asks">;
  panels: { id: string; title: string }[];
  commands: { id: string; title: string; registered: boolean }[];
}

/** The rows and the slots (views, keys, / commands, menus) of the served web parts, for `pluginsView`. */
export interface CompatOverlay {
  rows: ReadonlyMap<string, CompatRow>;
  installed?: BuiltinScan;
  surfaces: Partial<PluginsView>;
}

export interface PluginCompatOptions {
  /** The build's `builtin-plugins` folder. */
  dir: string;
  /** The build's v3 built-ins (the names to serve: those with a web part). */
  builtins: () => BuiltinScan;
  installed?: InstalledPlugins;
  local?: () => boolean;
  marked?: (plugin: string, view: string) => string[];
  audit: (entry: string) => void;
  /** A web part failed in the page: the plugin list is read again. */
  changed?: () => void;
  /** A local shipped program part can answer host requests for this web part. */
  program?: (name: string) => { problem: string | null; commands: readonly string[] } | null;
}

type Scanned = { plugin: CompatPlugin; problem: null } | { plugin: null; problem: string };

/** The capability whose Plugin API methods this window answers itself, and the frame calls that reach them. */
export const ROUTINES_PERMISSION = "routines";
const RoutineCalls = {
  list: z.strictObject({ botId: BotId }),
  change: z.strictObject({ botId: BotId, operation: z.enum(["pause", "resume", "cancel"]), id: z.string().min(1).max(2_200) }),
};

/** The v3 built-ins' web parts on Core v5: read once, served on demand, each read again when it is served. */
export class PluginCompat {
  private scanned: Map<string, Scanned> | null = null;
  private readonly failures = new Map<string, string>();
  private readonly loadedOnce = new Set<string>();
  private readonly asked = new Set<string>();

  constructor(private readonly options: PluginCompatOptions) {}

  /** The built-ins with a web part, read once (they change only with a new build). */
  private scan(): Map<string, Scanned> {
    if (this.scanned) return this.scanned;
    const scanned = new Map<string, Scanned>();
    for (const info of this.options.builtins().plugins) {
      if (!info.parts.includes("web")) continue;
      const found = readCompatPlugin(this.options.dir, info.name);
      const entry: Scanned = typeof found === "string" ? { plugin: null, problem: found }
        : found.web ? { plugin: found, problem: null } : { plugin: null, problem: "Its manifest names no web part." };
      scanned.set(info.name, entry);
    }
    return (this.scanned = scanned);
  }

  private installed(): BuiltinScan | undefined {
    return this.options.local?.() ? this.options.installed?.scan() : undefined;
  }

  private dir(name: string): string {
    return !this.scan().has(name) && this.options.installed ? this.options.installed.dir : this.options.dir;
  }

  /** A served plugin (its web part read and not failed in the page); null for any other name. */
  private live(name: string): CompatPlugin | null {
    const entry = this.known(name);
    if (!entry?.plugin || this.failures.has(name)) return null;
    return this.scan().has(name) || this.options.installed?.approved(name) ? entry.plugin : null;
  }

  /** A v3 built-in this window knows the web part of (served or not); undefined for every other name. */
  private known(name: string): Scanned | undefined {
    const builtin = this.scan().get(name);
    if (builtin) return builtin;
    if (!this.options.local?.()) return undefined;
    const found = this.options.installed?.manifest(name);
    return found?.web ? { plugin: found, problem: null } : undefined;
  }

  /** Whether a frame of this plugin may ask about itself here (`ownRequest`). */
  serves(name: string): boolean {
    return this.live(name) !== null;
  }

  overlay(): CompatOverlay {
    const rows = new Map<string, CompatRow>();
    const contributions: Contribution[] = [];
    const installed = this.installed();
    const entries = new Map(this.scan());
    for (const info of installed?.plugins ?? []) {
      const entry = this.known(info.name);
      if (entry) entries.set(info.name, entry);
    }
    for (const [name, entry] of entries) {
      const failure = this.failures.get(name);
      const plugin = entry.plugin;
      if (!plugin) { rows.set(name, { served: false, problem: entry.problem, hasHost: false, routed: null, panels: [], commands: [] }); continue; }
      const foreign = !this.scan().has(name);
      const asks = foreign ? this.options.installed?.asks(name) : null;
      const approved = !foreign || this.options.installed?.approved(name) === true;
      const program = this.options.program?.(name);
      if (!approved) {
        rows.set(name, { served: false, problem: "Review this plugin in Settings → Plugins.", hasHost: plugin.hasHost,
          routed: null, panels: [], commands: [], ...(asks ? { approval: { grant: "none", asks } } : {}) });
        continue;
      }
      const views = ofKind(plugin.contributions, "view").filter((view) => view.id.length <= 100);
      rows.set(name, {
        served: failure === undefined,
        problem: failure === undefined ? program?.problem ?? null : clip(`Its web part failed in the chat page and is off until the window restarts: ${failure}`, 2_000),
        hasHost: plugin.hasHost,
        ...(foreign ? { approval: { grant: asks?.tier ?? "read" } } : {}),
        routed: program && !program.problem ? "Its program part runs in the desktop plugin host."
          : !foreign && plugin.hasHost && plugin.permissions.includes(ROUTINES_PERMISSION) ? ROUTED_NOTE : null,
        panels: failure === undefined ? views.slice(0, 20).map((view) => ({ id: view.id, title: clip(view.title, 200) })) : [],
        commands: plugin.commands.map((command) => ({ id: command.id, title: command.title, registered: program?.commands.includes(command.id) ?? false })),
      });
      if (failure === undefined) contributions.push(...plugin.contributions);
    }
    const drawn = (name: string) => this.live(name) !== null;
    const views = viewSurfaces(contributions, drawn, this.options.marked);
    const commands = commandSurfaces(contributions);
    const surfaces: Partial<PluginsView> = {};
    for (const [key, list] of Object.entries({ ...views, ...commands })) if (list.length) Object.assign(surfaces, { [key]: list });
    return { rows, surfaces, installed };
  }

  /** `plugins.web`: every served web part, each read again now (one that cannot be is left out and logged). */
  webSpecs(): WebPluginSpecView[] {
    const specs: WebPluginSpecView[] = [];
    for (const name of [...this.scan().keys(), ...(this.installed()?.plugins.map(({ name }) => name) ?? [])]) {
      const plugin = this.live(name);
      if (!plugin) continue;
      const source = this.source(plugin);
      if (source === null) continue;
      specs.push({
        name, version: plugin.version, source, builtIn: this.scan().has(name), settings: { ...plugin.settings }, commands: plugin.commands.map((command) => ({ ...command })),
        styles: plugin.styles.map((style) => `botling-chat://chat/plugin-files/${name}/${style.split("/").map(encodeURIComponent).join("/")}`),
      });
    }
    return specs.slice(0, 100);
  }

  /** A web part's text, or null (logged) when it cannot be read now. */
  private source(plugin: CompatPlugin): string | null {
    const builtin = this.scan().has(plugin.name);
    const approved = builtin ? undefined : this.options.installed?.approvedHash(plugin.name);
    if (!builtin && !approved) return null;
    const opened = openInside(join(this.dir(plugin.name), plugin.name), plugin.web!, WEB_BYTES);
    if (!builtin && this.options.installed?.approvedHash(plugin.name) !== approved) return null;
    if (!opened.ok) { this.options.audit(`v3 web part of ${JSON.stringify(plugin.name)} not served: ${opened.problem}`); return null; }
    const text = opened.bytes!.toString("utf8");
    return text.length <= WEB_BYTES ? text : null;
  }

  /**
   * `plugins.file`: a stylesheet a served web part names, or a font or picture in the folder of one (registry.ts `webFile`'s
   * rule), as a link-free regular file under the cap; null for anything else.
   */
  file(name: string, path: string): { data: string; type: string } | null {
    const plugin = this.live(name);
    if (!plugin) return null;
    const parts = insideParts(path);
    if (!parts) return null;
    const wanted = parts.join("/");
    const ext = extname(wanted).toLowerCase();
    const type = FILE_TYPES.get(ext);
    if (!type) return null;
    const styles = plugin.styles.map((style) => insideParts(style)!.join("/"));
    const listed = styles.includes(wanted);
    const beside = ext !== ".css" && styles.some((style) => {
      const folder = posix.dirname(style);
      return folder === "." || wanted.startsWith(`${folder}/`);
    });
    if (!listed && !beside) return null;
    const opened = openInside(join(this.dir(name), name), parts, FILE_BYTES);
    if (!opened.ok || !opened.bytes || !this.live(name)) return null;
    return { data: opened.bytes.toString("base64"), type };
  }

  /** `plugins.panel`: a served plugin's view's frame (its web part and non-secret settings); null for a name not a built-in's. */
  panel(name: string, id: string): Answer | null {
    const entry = this.known(name);
    if (!entry) return null;
    const plugin = this.live(name);
    if (!plugin) return fail("conflict", clip(`Plugin ${JSON.stringify(name)} is not on: ${this.failures.get(name) ?? entry.problem ?? "its web part is off"}`, 2_000));
    const view = ofKind(plugin.contributions, "view").find((one) => one.id === id);
    if (!view) return fail("not_found", `No panel ${JSON.stringify(id)} of plugin ${JSON.stringify(name)}.`);
    const source = this.source(plugin);
    if (source === null) return fail("internal", `The web part of ${JSON.stringify(name)} cannot be read now.`);
    const settings: Record<string, boolean | number | string | null> = {};
    for (const [key, value] of Object.entries(plugin.settings)) settings[key] = value === null || typeof value !== "object" ? value as boolean | number | string | null : null;
    return ok({ title: clip(view.title, 200), source, settings });
  }

  /** A host-only request of a built-in: `forbidden` (it has a program part) or `not_found` (it has none); null: not a built-in's. */
  unsupported(name: string, what: string): Answer | null {
    const entry = this.known(name);
    if (!entry) return null;
    const key = `${name}\u0000${what}`;
    if (!this.asked.has(key) && this.asked.size < 500) {
      this.asked.add(key);
      this.options.audit(`v3 plugin ${JSON.stringify(name)} asked ${JSON.stringify(clip(what, 200))}: not answered on Core v5`);
    }
    return entry.plugin && !entry.plugin.hasHost ? fail("not_found", NO_HOST(name, what)) : fail("forbidden", HOST_ONLY(name, what));
  }

  /** The built-in a command id belongs to (`<plugin>.<…>`, the rule v3's commands follow); null: none of them. */
  owner(id: string): string | null {
    for (const name of this.scan().keys()) if (id.startsWith(`${name}.`)) return name;
    for (const { name } of this.installed()?.plugins ?? []) {
      if (id.startsWith(`${name}.`) && this.known(name)?.plugin?.commands.some((command) => command.id === id)) return name;
    }
    return null;
  }

  /**
   * A served built-in's frame call this window answers with one of its own commands: `list` / `change` of a plugin that declares
   * the `routines` permission become `routines.list` / `routines.change` (v3's program part forwards them to the Plugin API,
   * which creates none). Bad parameters answer `bad_request`; null: not such a call.
   */
  route(cmd: Command): Command | Answer | null {
    if (cmd.type !== "plugins.call" || (cmd.method !== "list" && cmd.method !== "change")) return null;
    const plugin = this.live(cmd.name);
    if (!plugin || !this.scan().has(cmd.name) || !plugin.permissions.includes(ROUTINES_PERMISSION)) return null;
    if (cmd.method === "list") {
      const params = RoutineCalls.list.safeParse(cmd.params);
      return params.success ? { type: "routines.list", botId: params.data.botId } : fail("bad_request", `${cmd.name}.list: the bot is missing or not a bot id.`);
    }
    const params = RoutineCalls.change.safeParse(cmd.params);
    if (!params.success) return fail("bad_request", `${cmd.name}.change: a routine can be paused, resumed or cancelled, by its bot and id.`);
    return { type: "routines.change", botId: params.data.botId, operation: params.data.operation, id: params.data.id };
  }

  /** The page loaded a web part: kept once in the log. */
  loaded(name: string): void {
    if (!this.known(name) || this.loadedOnce.has(name)) return;
    this.loadedOnce.add(name);
    this.options.audit(`v3 web part ${JSON.stringify(name)} loaded`);
  }

  /** A web part threw in the page: off until the window restarts (v3: until its files change), its row says why. */
  failed(name: string, message: string): void {
    if (!this.live(name)) return;
    this.failures.set(name, JSON.stringify(clip(message, 1_000)));
    this.options.audit(`v3 web part ${JSON.stringify(name)} failed: ${JSON.stringify(clip(message, 500))}`);
    this.options.changed?.();
  }

  /** A web part's `ccb.notify`: one clean line in the log (the main chat's line is botlingd's, not Core v5's). */
  notice(name: string, text: string): void {
    if (!this.known(name)) return;
    this.options.audit(`v3 plugin ${JSON.stringify(name)} notice: ${JSON.stringify(clip(text, 500))}`);
  }
}

/** What `answerCompatCommand` needs of `PluginCompat`. */
export type CompatHost = Readonly<Pick<PluginCompat, "webSpecs" | "file" | "panel" | "unsupported" | "owner" | "loaded" | "failed" | "notice" | "route">>;

/**
 * The plugin commands a v3 built-in's web part sends, answered for the built-ins only; null for any other plugin's (a
 * virtual plugin's, Core v5's), so the caller goes on to its own handlers.
 */
export function answerCompatCommand(cmd: Command, compat: CompatHost): Answer | null {
  switch (cmd.type) {
    case "plugins.web": return ok({ specs: compat.webSpecs() });
    case "plugins.file": {
      const file = compat.file(cmd.name, cmd.path);
      return file ? ok(file) : null;
    }
    case "plugins.loaded": compat.loaded(cmd.name); return null;
    case "plugins.failed": compat.failed(cmd.name, cmd.message); return null;
    case "plugins.notice": compat.notice(cmd.name, cmd.text); return null;
    case "plugins.panel": return compat.panel(cmd.name, cmd.panel);
    case "plugins.call": return compat.unsupported(cmd.name, `${cmd.name}.${cmd.method}`);
    case "plugins.command": case "plugins.tabCommand": case "plugins.linkCommand": {
      const owner = compat.owner(cmd.id);
      return owner === null ? null : compat.unsupported(owner, `${cmd.type} ${cmd.id}`);
    }
    case "plugins.linkTarget": case "plugins.tileImages": case "plugins.approvalAsk": case "plugins.approve":
      return compat.unsupported(cmd.name, cmd.type);
    default: return null;
  }
}
