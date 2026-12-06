// Core v5's loaded plugins → the v3 contract's `PluginsView` (plan §4.6, §6.3 item 4, §7). Three kinds of rows:
//   bridged    a v3 built-in plugin whose Core v5 counterpart is loaded (`bridgeIds`: the same id, or the id without the
//              `botling.` prefix, as `core-v5/plugins/report` stands in for v3's report plugin): on, no failure.
//   unbridged  a v3 built-in plugin Core v5 has no counterpart for (or did not load): kept, with `failure` saying why,
//              so it shows as "has a problem" and never drops out of the list (plan §6.3 item 4, CS-14).
//   Core v5's  a plugin only Core v5 has (its memory plugin, …): listed as well ("only more, never less").
// The v3 built-ins are what the build's manifests declare (`readBuiltinPlugins`), never a list of names kept here; a
// manifest that cannot be read is a `broken` row with why, so a built-in never goes missing without a word.
// `pluginsView` is pure; `PluginsBridge` reads `GET /api/plugins` / `POST /api/plugins/reload` through a narrow host and
// tells the window `plugins.updated` when the view changes. Core v5's frames (`ui.tabs/chatCards/pinItems`) are not
// served to the v3 window yet (Phase 3.2), so they are named in the row's `skipped`, not offered as tabs. The window's own
// rows (Core v5's Event Center, surfaces, hot update and machines, `v5-exclusives.ts`) are added last through `extend`.
// With `compat` (`plugin-compat.ts`, Phase 4) the v3 built-ins' web parts are served: a web-only plugin runs with no failure,
// one with a program part says its host-only calls answer an error, and their views go into v3's slots.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, type Stats } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import type { Event, PluginsView, PluginView } from "../../contract";
import { PluginName } from "../../contract/views-settings";
import { pilotPlugins, type PilotInput, type PilotPlugin, type PilotResult } from "../../contract/pilot";
import { errorText } from "../../core/error-text";
import { HOST_CALLS_NOTE, HOST_ONLY_FAILURE, type CompatOverlay, type CompatRow } from "./plugin-compat";

export type PluginPart = PluginView["parts"][number];
type BrokenRow = PluginsView["broken"][number];

/** What the window knows of one v3 built-in plugin from its `package.json` (`readBuiltinPlugins`). */
export interface BuiltinPluginInfo {
  name: string;
  title: string;
  version: string;
  description: string | null;
  parts: PluginPart[];
  permissions: string[];
}

/** The build's v3 built-ins: the manifests that were read, and each one that could not be, with why. */
export interface BuiltinScan { plugins: BuiltinPluginInfo[]; broken: BrokenRow[] }

/** Where Core v5's plugin list stands: read, or why not. */
export type CorePlugins = { ok: true; plugins: readonly PilotPlugin[] } | { ok: false; problem: string };

export interface PluginsViewInput {
  builtins: BuiltinScan;
  core: CorePlugins;
  /** The ids Core v5 refused on its last reload. */
  rejected?: readonly string[];
  /** The v3 built-ins' web parts this window serves (`PluginCompat.overlay`); absent: none are. */
  compat?: CompatOverlay;
}

const PLUGINS_MAX = 200;
const BROKEN_MAX = 200;
const clip = (text: string, max: number): string => text.slice(0, max);
const SLOTS = ["tabs", "chatCards", "pinItems"] as const;
/** The prefix of v3's own plugin ids; Core v5 ships some of their counterparts without it. */
const OWN_PREFIX = "botling.";

const UNREACHABLE = (problem: string) => `Core v5 did not list its plugins (${problem}), so this plugin cannot run now.`;
const NEEDS_HOST = "Its program part needs the v3-compatible plugin host, which is not wired to Core v5 yet (Phase 2.6 / 4).";
const NEEDS_WEB = "Its web part is not served to the chat page on Core v5 yet (Phase 1.6).";
const NOT_LOADED = (ids: readonly string[]) => `Core v5 has not loaded ${ids.map((id) => JSON.stringify(id)).join(" or ")}, the plugin that stands in for it.`;
const WEB_PART_NOTE = "v3 web part: not served to the chat page on Core v5 yet (Phase 1.6); Core v5's counterpart runs the rest.";
const REFUSED = (id: string) => `Core v5 refused ${JSON.stringify(id)} on its last reload.`;

/** A `broken` row with both of its texts clipped to the contract's limits. */
function brokenRow(folder: string, problem: string): BrokenRow {
  return { folder: clip(folder, 214), problems: [clip(problem, 2_000)] };
}

/**
 * The Core v5 ids that bridge a v3 built-in, first found wins: its own id, then the id without `botling.` (computed
 * from the name, never an object lookup, so a name such as "constructor" never reaches a prototype, CS-01).
 */
export function bridgeIds(name: string): readonly string[] {
  const bare = name.startsWith(OWN_PREFIX) ? name.slice(OWN_PREFIX.length) : "";
  return bare ? [name, bare] : [name];
}

/** The `skipped` lines for a Core v5 plugin's frames this window does not show yet. */
function frameNotes(plugin: PilotPlugin): string[] {
  const notes: string[] = [];
  for (const slot of SLOTS) {
    for (const entry of plugin.ui?.[slot] ?? []) {
      notes.push(clip(`Core v5 ${slot} ${entry.id}${entry.title ? ` (${entry.title})` : ""}: not shown in this window yet (Phase 3.2).`, 2_000));
    }
  }
  return notes.slice(0, 50);
}

function row(info: BuiltinPluginInfo, failure: string | null, extra: Partial<PluginView> = {}): PluginView {
  const hasHost = info.parts.includes("host");
  return {
    name: info.name,
    title: clip(info.title || info.name, 200),
    version: clip(info.version, 100),
    description: info.description === null ? null : clip(info.description, 2_000),
    enabled: true,
    failure: failure === null ? null : clip(failure, 2_000),
    hostState: !hasHost ? "none" : failure === null ? "running" : "failed",
    installedFrom: null,
    builtIn: true,
    permissions: info.permissions.slice(0, 20).map((permission) => clip(permission, 40)),
    parts: [...new Set(info.parts)].slice(0, 4),
    settings: [],
    commands: [],
    panels: [],
    ...extra,
  };
}

/** Why a v3 built-in with no Core v5 counterpart cannot run here (its parts decide which piece is missing); null: it runs. */
function unbridgedReason(info: BuiltinPluginInfo, tried: readonly string[], web: CompatRow | undefined): string | null {
  if (web && info.parts.includes("web")) return web.problem ?? (web.hasHost && !web.routed ? HOST_ONLY_FAILURE : null);
  if (info.parts.includes("host")) return NEEDS_HOST;
  if (info.parts.includes("web")) return NEEDS_WEB;
  return NOT_LOADED(tried);
}

/** A served web part's panels and commands on its row (and, when its program part's calls are answered here, that note). */
function webExtras(web: CompatRow | undefined): Partial<PluginView> {
  if (!web?.served) return {};
  return { panels: web.panels.slice(0, 20), commands: web.commands.slice(0, 100), ...(web.routed ? { skipped: [clip(web.routed, 2_000)] } : {}) };
}

/** The slots of the served web parts whose plugin has a row (each list at the contract's cap). */
function compatSurfaces(compat: CompatOverlay | undefined, shown: ReadonlySet<string>): Partial<PluginsView> {
  const out: Partial<PluginsView> = {};
  if (!compat) return out;
  for (const [key, list] of Object.entries(compat.surfaces)) {
    if (!Array.isArray(list)) continue;
    const kept = (list as readonly { plugin: string }[]).filter((entry) => shown.has(entry.plugin));
    if (kept.length) Object.assign(out, { [key]: kept });
  }
  return out;
}

/**
 * The window's `PluginsView` on Core v5. Every v3 built-in the build declares comes first, in its order; then each Core v5
 * plugin no v3 row claimed. The build's unreadable manifests, ids that are not v3 plugin names, refused ids that name no
 * row and rows past 200 go to `broken` with why, never silently away.
 */
export function pluginsView(input: PluginsViewInput): PluginsView {
  const infos = new Map<string, BuiltinPluginInfo>();
  for (const info of input.builtins.plugins) if (!infos.has(info.name)) infos.set(info.name, info);
  const loaded = new Map<string, PilotPlugin>();
  if (input.core.ok) for (const plugin of input.core.plugins) if (!loaded.has(plugin.pluginId)) loaded.set(plugin.pluginId, plugin);
  const rejected = new Set(input.rejected ?? []);
  const claimed = new Set<string>();
  const plugins: PluginView[] = [];
  const broken: BrokenRow[] = input.builtins.broken.map((one) => ({
    folder: clip(one.folder, 214), problems: one.problems.slice(0, 50).map((problem) => clip(problem, 2_000)),
  }));

  for (const info of infos.values()) {
    if (!PluginName.safeParse(info.name).success) {
      broken.push(brokenRow(info.name, "Not a plugin name the window can show."));
      continue;
    }
    const ids = bridgeIds(info.name);
    const web = input.compat?.rows.get(info.name);
    if (!input.core.ok) {
      plugins.push(row(info, UNREACHABLE(input.core.problem)));
      continue;
    }
    const id = ids.find((one) => loaded.has(one));
    if (id !== undefined) {
      const plugin = loaded.get(id)!;
      claimed.add(id);
      // Core v5's plugin runs the engine side; the v3 web part (its tab, panels, chat bars) is served or why not is said, never hidden.
      const webNote = !info.parts.includes("web") ? [] : !web ? [WEB_PART_NOTE] : web.problem ? [clip(`v3 web part not served: ${web.problem}`, 2_000)]
        : web.routed ? [clip(web.routed, 2_000)] : web.hasHost ? [HOST_CALLS_NOTE] : [];
      const notes = [...webNote, ...frameNotes(plugin)].slice(0, 50);
      plugins.push(row(info, null, {
        installedFrom: clip(`core-v5:${id}@${plugin.revision}`, 2_000),
        ...webExtras(web),
        ...(notes.length ? { skipped: notes } : {}),
      }));
      continue;
    }
    for (const one of ids) claimed.add(one);
    const refused = ids.find((one) => rejected.has(one));
    plugins.push(row(info, refused !== undefined ? REFUSED(refused) : unbridgedReason(info, ids, web), webExtras(web)));
  }

  if (input.core.ok) {
    for (const plugin of loaded.values()) {
      if (claimed.has(plugin.pluginId)) continue;
      if (!PluginName.safeParse(plugin.pluginId).success) {
        broken.push(brokenRow(plugin.pluginId, "Core v5 loaded it, but its id is not a plugin name the window can show."));
        continue;
      }
      const notes = frameNotes(plugin);
      plugins.push(row({ name: plugin.pluginId, title: plugin.pluginId, version: plugin.version ?? "", description: "Loaded by Core v5.", parts: [], permissions: [] }, null, {
        installedFrom: clip(`core-v5:${plugin.pluginId}@${plugin.revision}`, 2_000),
        ...(notes.length ? { skipped: notes } : {}),
      }));
    }
  }
  // A refused id that names no row (a new plugin Core v5 would not load) is shown as a broken folder.
  for (const id of rejected) {
    if (claimed.has(id) || loaded.has(id)) continue;
    broken.push(brokenRow(id, REFUSED(id)));
  }

  for (const dropped of plugins.slice(PLUGINS_MAX)) broken.push(brokenRow(dropped.name, "More plugins than the window lists (200)."));
  const shown = plugins.slice(0, PLUGINS_MAX);
  return {
    ...(input.core.ok ? compatSurfaces(input.compat, new Set(shown.map((one) => one.name))) : {}),
    plugins: shown,
    broken: broken.slice(0, BROKEN_MAX),
    host: input.core.ok ? { running: true, problem: null } : { running: false, problem: clip(UNREACHABLE(input.core.problem), 2_000) },
    secretsProblem: null,
  };
}

const MANIFEST_BYTES = 256 * 1024;
/** A decorative field that is missing or of the wrong kind reads as absent; only the name decides whether it is a plugin. */
const optionalText = z.string().optional().catch(undefined);
/** The fields of a built-in's `package.json` the view reads (the rest is ignored). */
const BuiltinManifest = z.object({
  name: PluginName,
  displayName: optionalText,
  version: optionalText,
  description: optionalText,
  ccb: z.object({
    web: z.unknown().optional(),
    host: z.unknown().optional(),
    claude: z.unknown().optional(),
    permissions: z.array(z.string()).optional().catch(undefined),
    contributes: z.object({ components: z.unknown().optional() }).optional().catch(undefined),
  }).optional().catch(undefined),
});

/** One built-in's `package.json` → what the view needs; null when it is not a usable manifest. */
export function builtinInfo(raw: unknown): BuiltinPluginInfo | null {
  const parsed = BuiltinManifest.safeParse(raw);
  if (!parsed.success) return null;
  const { name, displayName, version, description, ccb } = parsed.data;
  const parts: PluginPart[] = [];
  if (ccb?.web) parts.push("web");
  if (ccb?.host) parts.push("host");
  if (ccb?.claude) parts.push("claude");
  if (ccb?.contributes?.components) parts.push("components");
  return {
    name,
    title: clip(displayName?.trim() || name, 200),
    version: clip(version ?? "", 100),
    description: description === undefined ? null : clip(description, 2_000),
    parts,
    permissions: (ccb?.permissions ?? []).slice(0, 20).map((permission) => clip(permission, 40)),
  };
}

const sameNode = (a: { dev: number; ino: number }, b: { dev: number; ino: number }) => a.dev === b.dev && a.ino === b.ino;

/**
 * One built-in's manifest, or why it cannot be read. The plugin folder must be a real folder (not a link); its
 * `package.json` is opened without following a link, checked on the open file (a regular file under 256 KiB) and read
 * from that same file; the folder must still be the one first seen once it is read.
 */
function readManifest(dir: string, entry: string): BuiltinPluginInfo | string {
  const folder = join(dir, entry);
  let before: Stats;
  try { before = lstatSync(folder); } catch (error) { return `The plugin folder cannot be read (${errorText(error)}).`; }
  if (!before.isDirectory()) return "The plugin folder is a link or not a folder; it is not read.";
  let fd: number;
  try { fd = openSync(join(folder, "package.json"), constants.O_RDONLY | constants.O_NOFOLLOW); } catch (error) {
    return `Its package.json cannot be opened (${errorText(error)}).`;
  }
  let text: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return "Its package.json is not a regular file.";
    if (stat.size > MANIFEST_BYTES) return "Its package.json is larger than 256 KiB.";
    text = readFileSync(fd, "utf8");
  } catch (error) {
    return `Its package.json cannot be read (${errorText(error)}).`;
  } finally {
    closeSync(fd);
  }
  let after: Stats;
  try { after = lstatSync(folder); } catch (error) { return `The plugin folder changed while it was read (${errorText(error)}).`; }
  if (!after.isDirectory() || !sameNode(before, after)) return "The plugin folder changed while it was read; it is not used.";
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (error) { return `Its package.json is not JSON (${errorText(error)}).`; }
  const info = builtinInfo(raw);
  if (!info) return "Its package.json has no usable plugin name.";
  if (info.name !== entry) return `Its package.json names ${JSON.stringify(info.name)}, not its folder.`;
  return info;
}

/**
 * The v3 built-ins a build's `builtin-plugins` folder declares (each `<name>/package.json`). A folder or manifest that
 * cannot be read is a `broken` row with why; a folder that cannot be listed at all is one row naming it. Plain files
 * beside the plugin folders (a README) are not plugins and are passed over.
 */
export function readBuiltinPlugins(dir: string): BuiltinScan {
  let entries: string[];
  try { entries = readdirSync(dir); } catch (error) {
    return { plugins: [], broken: [brokenRow(basename(dir), `The window could not list its built-in plugins (${errorText(error)}).`)] };
  }
  const scan: BuiltinScan = { plugins: [], broken: [] };
  for (const entry of entries.sort()) {
    if (!PluginName.safeParse(entry).success) continue;
    let kind: Stats;
    try { kind = lstatSync(join(dir, entry)); } catch (error) {
      scan.broken.push(brokenRow(entry, `The plugin folder cannot be read (${errorText(error)}).`));
      continue;
    }
    if (kind.isFile()) continue;
    const found = readManifest(dir, entry);
    if (typeof found === "string") scan.broken.push(brokenRow(entry, found));
    else scan.plugins.push(found);
  }
  return scan;
}

/** What `PluginsBridge` needs of the client (`XHost`, plan S4). */
export interface PluginsBridgeHost {
  post(input: PilotInput): Promise<PilotResult>;
  builtins(): BuiltinScan;
  emit(event: Extract<Event, { type: "plugins.updated" }>): void;
  /** Adds the window's own rows (the Core v5 virtual plugins, `v5-exclusives.ts`) to every view; absent: none. */
  extend?(view: PluginsView): PluginsView;
  /** The v3 built-ins' web parts this window serves (`plugin-compat.ts`); absent: none. */
  compat?(): CompatOverlay;
}

const ReloadAnswer = z.object({ rejected: z.array(z.string()) });

/** Reads Core v5's plugins, keeps the last view, and tells the window when it changes. */
export class PluginsBridge {
  private last: PluginsView;
  /** The last view before the window's own rows were added (`extended` adds them again when they change). */
  private base: PluginsView;
  private rejected: readonly string[] = [];

  constructor(private readonly host: PluginsBridgeHost) {
    this.base = pluginsView({ builtins: host.builtins(), core: { ok: false, problem: "not read yet" }, ...this.compat() });
    this.last = host.extend ? host.extend(this.base) : this.base;
  }

  /** The last view (before the first read: every v3 built-in, each saying Core v5 was not read yet). */
  view(): PluginsView {
    return this.last;
  }

  /** `plugins.list`: reads `GET /api/plugins` now. */
  async list(): Promise<PluginsView> {
    const result = await this.host.post({ type: "plugins" });
    const parsed = result.ok ? pilotPlugins.safeParse(result.value) : null;
    const core: CorePlugins = parsed?.success ? { ok: true, plugins: parsed.data }
      : { ok: false, problem: result.ok ? "an answer this window cannot read" : `Core v5 answered ${result.status}` };
    return this.keep(pluginsView({ builtins: this.host.builtins(), core, rejected: this.rejected, ...this.compat() }));
  }

  private compat(): { compat?: CompatOverlay } {
    return this.host.compat ? { compat: this.host.compat() } : {};
  }

  /** `POST /api/plugins/reload`, then a fresh list; Core v5's refused ids stay on the view until the next reload. */
  async reload(): Promise<{ view: PluginsView; rejected: readonly string[]; reloaded: boolean }> {
    const result = await this.host.post({ type: "reloadPlugins" });
    const parsed = result.ok ? ReloadAnswer.safeParse(result.value) : null;
    if (parsed?.success) this.rejected = parsed.data.rejected.slice(0, 200);
    const view = await this.list();
    return { view, rejected: this.rejected, reloaded: parsed?.success === true };
  }

  /** Core v5's SSE said `plugins`: read again (the window hears `plugins.updated` only when something changed). */
  changed(): Promise<PluginsView> {
    return this.list();
  }

  /** The window's own rows changed (a surface granted, another machine): the last view with them again, told when it differs. */
  extended(): PluginsView {
    return this.keep(this.base);
  }

  private keep(base: PluginsView): PluginsView {
    this.base = base;
    const view = this.host.extend ? this.host.extend(base) : base;
    const same = JSON.stringify(view) === JSON.stringify(this.last);
    this.last = view;
    if (!same) this.host.emit({ type: "plugins.updated", plugins: view });
    return view;
  }
}
