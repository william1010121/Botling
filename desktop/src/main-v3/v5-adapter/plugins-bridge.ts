// Core v5's loaded plugins → the v3 contract's `PluginsView` (plan §4.6, §6.3 item 4, §7). Three kinds of rows:
//   bridged    a v3 built-in plugin whose Core v5 counterpart is loaded (`TIER1_BRIDGE`, else the same id): on, no failure.
//   unbridged  a v3 built-in plugin Core v5 has no counterpart for (or did not load): kept, with `failure` saying why,
//              so it shows as "has a problem" and never drops out of the list (plan §6.3 item 4, CS-14).
//   Core v5's  a plugin only Core v5 has (`botling.memory`, …): listed as well ("only more, never less").
// `pluginsView` is pure; `PluginsBridge` reads `GET /api/plugins` / `POST /api/plugins/reload` through a narrow host and
// tells the window `plugins.updated` when the view changes. Core v5's frames (`ui.tabs/chatCards/pinItems`) are not
// served to the v3 window yet (Phase 3.2), so they are named in the row's `skipped`, not offered as tabs.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Event, PluginsView, PluginView } from "../../contract";
import { PluginName } from "../../contract/views-settings";
import { pilotPlugins, type PilotInput, type PilotPlugin, type PilotResult } from "../../contract/pilot";

/** The 18 plugins v3 ships (`docs/plugin-tiers.md`): each one is in every view, bridged or with its reason. */
export const BUILTIN_PLUGIN_NAMES = [
  "botling.note", "botling.board", "botling.cards", "botling.catchup", "botling.routines", "botling.report",
  "botling.orchestration", "botling.design",
  "botling.pin-area", "botling.git", "botling.terminal", "botling.whiteboard", "botling.component-studio", "botling.dev",
  "botling.usage", "botling.chat-extras", "botling.deps", "ccb-latex",
] as const;

/**
 * v3 built-in → the Core v5 plugin ids that stand in for it, first found wins (plan §7). A v3 plugin not listed here is
 * bridged by a Core v5 plugin of the same id, if one is loaded. `botling.report` is `report` in `core-v5/plugins/report`.
 */
export const TIER1_BRIDGE: ReadonlyMap<string, readonly string[]> = new Map([
  ["botling.note", ["botling.note"]],
  ["botling.catchup", ["botling.catchup"]],
  ["botling.board", ["botling.board"]],
  ["botling.cards", ["botling.cards"]],
  ["botling.report", ["botling.report", "report"]],
  ["botling.usage", ["botling.usage"]],
  ["botling.design", ["botling.design"]],
  ["botling.orchestration", ["botling.orchestration"]],
]);

export type PluginPart = PluginView["parts"][number];

/** What the window knows of one v3 built-in plugin from its `package.json` (`readBuiltinPlugins`). */
export interface BuiltinPluginInfo {
  name: string;
  title: string;
  version: string;
  description: string | null;
  parts: PluginPart[];
  permissions: string[];
}

/** Where Core v5's plugin list stands: read, or why not. */
export type CorePlugins = { ok: true; plugins: readonly PilotPlugin[] } | { ok: false; problem: string };

export interface PluginsViewInput {
  /** The v3 built-ins read from the build (may be empty or partial: every `BUILTIN_PLUGIN_NAMES` entry is listed anyway). */
  builtins: readonly BuiltinPluginInfo[];
  core: CorePlugins;
  /** The ids Core v5 refused on its last reload. */
  rejected?: readonly string[];
}

const PLUGINS_MAX = 200;
const clip = (text: string, max: number): string => text.slice(0, max);
const SLOTS = ["tabs", "chatCards", "pinItems"] as const;

const UNREACHABLE = (problem: string) => `Core v5 did not list its plugins (${problem}), so this plugin cannot run now.`;
const NEEDS_HOST = "Its program part needs the v3-compatible plugin host, which is not wired to Core v5 yet (Phase 2.6 / 4).";
const NEEDS_WEB = "Its web part is not served to the chat page on Core v5 yet (Phase 1.6).";
const NOT_LOADED = (ids: readonly string[]) => `Core v5 has not loaded ${ids.map((id) => JSON.stringify(id)).join(" or ")}, the plugin that stands in for it.`;
const WEB_PART_NOTE = "v3 web part: not served to the chat page on Core v5 yet (Phase 1.6); Core v5's counterpart runs the rest.";
const REFUSED = (id: string) => `Core v5 refused ${JSON.stringify(id)} on its last reload.`;

/** The Core v5 ids that bridge a v3 built-in (a Map lookup: a name such as "constructor" never reaches a prototype, CS-01). */
export function bridgeIds(name: string): readonly string[] {
  return TIER1_BRIDGE.get(name) ?? [name];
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

function fallbackInfo(name: string): BuiltinPluginInfo {
  return { name, title: name, version: "", description: null, parts: [], permissions: [] };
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

/** Why a v3 built-in with no Core v5 counterpart cannot run here (its parts decide which piece is missing). */
function unbridgedReason(info: BuiltinPluginInfo, tried: readonly string[], explicit: boolean): string {
  if (explicit) return NOT_LOADED(tried);
  if (info.parts.includes("host")) return NEEDS_HOST;
  if (info.parts.includes("web")) return NEEDS_WEB;
  return NOT_LOADED(tried);
}

/**
 * The window's `PluginsView` on Core v5. Every v3 built-in comes first, in `BUILTIN_PLUGIN_NAMES` order (then any other
 * built-in the build has); then each Core v5 plugin no v3 row claimed. An id that is not a v3 plugin name goes to
 * `broken` with why, never silently away.
 */
export function pluginsView(input: PluginsViewInput): PluginsView {
  const infos = new Map<string, BuiltinPluginInfo>();
  for (const info of input.builtins) if (!infos.has(info.name)) infos.set(info.name, info);
  const names = [...new Set<string>([...BUILTIN_PLUGIN_NAMES, ...infos.keys()])];
  const loaded = new Map<string, PilotPlugin>();
  if (input.core.ok) for (const plugin of input.core.plugins) if (!loaded.has(plugin.pluginId)) loaded.set(plugin.pluginId, plugin);
  const rejected = new Set(input.rejected ?? []);
  const claimed = new Set<string>();
  const plugins: PluginView[] = [];
  const broken: PluginsView["broken"] = [];

  for (const name of names) {
    const info = infos.get(name) ?? fallbackInfo(name);
    if (!PluginName.safeParse(name).success) {
      broken.push({ folder: clip(name, 214), problems: ["Not a plugin name the window can show."] });
      continue;
    }
    const ids = bridgeIds(name);
    if (!input.core.ok) {
      plugins.push(row(info, UNREACHABLE(input.core.problem)));
      continue;
    }
    const id = ids.find((one) => loaded.has(one));
    if (id !== undefined) {
      const plugin = loaded.get(id)!;
      claimed.add(id);
      // Core v5's plugin runs the engine side; the v3 web part (its tab, panels, chat bars) is not served yet: said, not hidden.
      const notes = [...(info.parts.includes("web") ? [WEB_PART_NOTE] : []), ...frameNotes(plugin)].slice(0, 50);
      plugins.push(row(info, null, {
        installedFrom: clip(`core-v5:${id}@${plugin.revision}`, 2_000),
        ...(notes.length ? { skipped: notes } : {}),
      }));
      continue;
    }
    for (const one of ids) claimed.add(one);
    const refused = ids.find((one) => rejected.has(one));
    plugins.push(row(info, refused !== undefined ? REFUSED(refused) : unbridgedReason(info, ids, TIER1_BRIDGE.has(name))));
  }

  if (input.core.ok) {
    for (const plugin of loaded.values()) {
      if (claimed.has(plugin.pluginId)) continue;
      if (!PluginName.safeParse(plugin.pluginId).success) {
        broken.push({ folder: clip(plugin.pluginId, 214), problems: ["Core v5 loaded it, but its id is not a plugin name the window can show."] });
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
    broken.push({ folder: clip(id, 214), problems: [REFUSED(id)] });
  }

  const kept = plugins.slice(0, PLUGINS_MAX);
  for (const dropped of plugins.slice(PLUGINS_MAX)) broken.push({ folder: clip(dropped.name, 214), problems: ["More plugins than the window lists (200)."] });
  return {
    plugins: kept,
    broken: broken.slice(0, 200),
    host: input.core.ok ? { running: true, problem: null } : { running: false, problem: clip(UNREACHABLE(input.core.problem), 2_000) },
    secretsProblem: null,
  };
}

const PART_KEYS = ["web", "host", "claude"] as const;
const MANIFEST_BYTES = 256 * 1024;

/** One built-in's `package.json` → what the view needs; null when it is not a usable manifest. */
export function builtinInfo(raw: unknown): BuiltinPluginInfo | null {
  if (typeof raw !== "object" || raw === null) return null;
  const json = raw as Record<string, unknown>;
  const name = json.name;
  if (typeof name !== "string" || !PluginName.safeParse(name).success) return null;
  const ccb = typeof json.ccb === "object" && json.ccb !== null ? json.ccb as Record<string, unknown> : {};
  const contributes = typeof ccb.contributes === "object" && ccb.contributes !== null ? ccb.contributes as Record<string, unknown> : {};
  const parts: PluginPart[] = PART_KEYS.filter((part) => typeof ccb[part] === "string");
  if (contributes.components) parts.push("components");
  const permissions = Array.isArray(ccb.permissions) ? ccb.permissions.filter((one): one is string => typeof one === "string") : [];
  const title = typeof json.displayName === "string" && json.displayName.trim() ? json.displayName.trim() : name;
  return {
    name,
    title: clip(title, 200),
    version: typeof json.version === "string" ? clip(json.version, 100) : "",
    description: typeof json.description === "string" ? clip(json.description, 2_000) : null,
    parts,
    permissions: permissions.slice(0, 20).map((permission) => clip(permission, 40)),
  };
}

/**
 * The v3 built-ins in a build's `builtin-plugins` folder (each `<name>/package.json`, a regular file under 256 KiB, not
 * a link). A folder that cannot be read gives none: `pluginsView` still lists every `BUILTIN_PLUGIN_NAMES` entry.
 */
export function readBuiltinPlugins(dir: string): BuiltinPluginInfo[] {
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return []; }
  const found: BuiltinPluginInfo[] = [];
  for (const entry of entries.sort()) {
    if (!PluginName.safeParse(entry).success) continue;
    const file = join(dir, entry, "package.json");
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > MANIFEST_BYTES) continue;
      const info = builtinInfo(JSON.parse(readFileSync(file, "utf8")));
      if (info && info.name === entry) found.push(info);
    } catch {
      // Not a usable manifest: the name list still shows it, with its reason.
    }
  }
  return found;
}

/** What `PluginsBridge` needs of the client (`XHost`, plan S4). */
export interface PluginsBridgeHost {
  post(input: PilotInput): Promise<PilotResult>;
  builtins(): readonly BuiltinPluginInfo[];
  emit(event: Extract<Event, { type: "plugins.updated" }>): void;
}

const reloadResult = (value: unknown): string[] | null => {
  if (typeof value !== "object" || value === null || !Array.isArray((value as { rejected?: unknown }).rejected)) return null;
  const list = (value as { rejected: unknown[] }).rejected;
  return list.every((one) => typeof one === "string") ? list.slice(0, 200) as string[] : null;
};

/** Reads Core v5's plugins, keeps the last view, and tells the window when it changes. */
export class PluginsBridge {
  private last: PluginsView;
  private rejected: readonly string[] = [];

  constructor(private readonly host: PluginsBridgeHost) {
    this.last = pluginsView({ builtins: host.builtins(), core: { ok: false, problem: "not read yet" } });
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
    return this.keep(pluginsView({ builtins: this.host.builtins(), core, rejected: this.rejected }));
  }

  /** `POST /api/plugins/reload`, then a fresh list; Core v5's refused ids stay on the view until the next reload. */
  async reload(): Promise<{ view: PluginsView; rejected: readonly string[]; reloaded: boolean }> {
    const result = await this.host.post({ type: "reloadPlugins" });
    const rejected = result.ok ? reloadResult(result.value) : null;
    if (rejected !== null) this.rejected = rejected;
    const view = await this.list();
    return { view, rejected: this.rejected, reloaded: rejected !== null };
  }

  /** Core v5's SSE said `plugins`: read again (the window hears `plugins.updated` only when something changed). */
  changed(): Promise<PluginsView> {
    return this.list();
  }

  private keep(view: PluginsView): PluginsView {
    const same = JSON.stringify(view) === JSON.stringify(this.last);
    this.last = view;
    if (!same) this.host.emit({ type: "plugins.updated", plugins: view });
    return view;
  }
}
