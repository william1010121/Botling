// The plugin library: <core>/plugins/<name>/ with a package.json each, as 1.x's `PluginRegistry`
// (Plugins.swift). It keeps which plugins are on, their settings and which broke in <core>/plugins.json
// (1.x's format: disabled, settings, failures by fingerprint, installed), and is read again every
// 1.5 s, so an edited plugin reloads without a restart. Secret settings are not in plugins.json: they
// are sealed (secrets.ts).
//
// Built-in plugins (step M11: ccb-latex, botling.cards, botling.design) are read from the app's own folder
// first, as 1.x's `builtIns` root: read-only, on until you turn them off, and a plugin of the same name in
// the library replaces one when its version is the same or newer (versions.ts; an older library copy is ignored). Since Phase 4a web parts run in the chat page again (it has an origin of its
// own), with 1.x's "last version that worked" to fall back on when a new one breaks.
import { z } from "zod";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, extname, join, normalize, posix, relative, resolve, sep } from "node:path";
import { writeFileAtomic } from "../durable/atomic";
import { checkPlugin, diskFolder, loadPlugin, presentNameWarning, readManifest, title, type JSONValue, type PluginManifest, type PluginPanel } from "./manifest";
import { insidePlugin, type Contribution } from "./contributions";
import { cleanTokens } from "../../../../Web/src/component-tokens";
import { ContributionKernel } from "./kernel-list";
import type { SecretStore } from "./secrets";
import { swiftPrettyJSON } from "../swift-json";
import { listInspectQueries, runInspect, type InspectContext, type InspectResult } from "./introspect";
import { libraryCopyWins } from "./versions";
import { folderHash, isMigratedName, OFFICIAL } from "./catalog";
import { catchupUpgrade } from "./catchup-upgrade";
import { PushedCopies } from "./overrides";

/** A plugin's web part as the chat page loads it (`WebPluginSpec`). `styles` are paths in the plugin's folder. */
export interface WebSpec {
  name: string;
  version: string;
  source: string;
  styles: string[];
  settings: Record<string, JSONValue>;
  commands: { id: string; title: string; key?: string }[];
  /** Ships with Botling (a library plugin of the same name that replaced it is not): the chat page lends it its own parts (`ccb.page`). */
  builtIn?: boolean;
}

/** File types a web part's stylesheet may bring along (fonts, pictures). */
const WEB_FILE_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".otf": "font/otf",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
};

export interface InstalledPlugin {
  manifest: PluginManifest;
  folder: string;
  /** Shipped with Botling (read-only, always approved); a plugin of the same name in the library at the same or a newer version replaces it. */
  builtIn: boolean;
  /**
   * A library plugin running in place of a built-in one of the same name: the built-in's version. When `builtIn` is also true it is a
   * catalog update of the built-in whose files still hash to what the catalog check recorded (`revisions`): it keeps the built-in's rights.
   */
  replacesBuiltIn?: string;
  /**
   * A built-in plugin running from a newer build pushed into the core's `builtin-overrides` (overrides.ts) instead of the build's own
   * folder: the shipped copy's version and when it was pushed. It is still `builtIn`, with the shipped plugin's rights.
   */
  pushed?: { shippedVersion: string; pushedAt: number };
  /** A built-in plugin running while the library holds an older copy (or one with a version that is not a semver), ignored: that copy. */
  ignoredLibraryCopy?: { folder: string; version: string };
  enabled: boolean;
  /** Why it was turned off when it broke (until its files change). */
  failure: string | null;
  /** Installed from outside (git, a folder): where from. */
  installedFrom: string | null;
  /**
   * The entries of its `contributes` this Botling skips, with why (a slot, `where` or `forRole` it does not know, a wrong field):
   * the rest of the plugin loads. Shown on the Plugins page and logged once. Left out when there are none.
   */
  skipped?: string[];
}

/** What the plugin host needs to run one program part (`HostPluginSpec` in Web/host/src/host.ts). */
export interface HostSpec {
  name: string;
  version: string;
  main: string;
  /** The plugin's folder (`api.plugin.dir`; without it, the main module's folder). */
  dir?: string;
  fingerprint: string;
  settings: Record<string, JSONValue>;
  /** Botling's own settings it may read (`settings.app`); the core adds them. */
  app?: Record<string, JSONValue>;
  storageDir: string;
  /** Botling's data folder, for a built-in plugin taking over files the core used to keep there (`api.plugin.appDataDir`). */
  appDataDir?: string;
}

interface State {
  whiteboardEnablement?: string;
  catchupDataUpgraded?: true;
  disabled: string[];
  settings: Record<string, Record<string, JSONValue>>;
  failures: Record<string, { message: string; fingerprint: string }>;
  installed?: Record<string, string>;
  /**
   * A built-in plugin's catalog update: the folder hash the catalog check verified when it was installed (`noteInstalled`). The library
   * copy keeps the built-in's rights only while its folder still hashes to this (`revisionVerified`).
   */
  revisions?: Record<string, string>;
  /** Keys plugins bound to their own commands (`keybindings.set`; null: no key), over their manifests'. */
  keys?: Record<string, Record<string, string | null>>;
}

const emptyState = (): State => ({ disabled: [], settings: {}, failures: {}, installed: {} });

function readState(file: string): State {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<State>;
    const state = emptyState();
    if (typeof value.whiteboardEnablement === "string") state.whiteboardEnablement = value.whiteboardEnablement;
    if (value.catchupDataUpgraded === true) state.catchupDataUpgraded = true;
    if (Array.isArray(value.disabled)) state.disabled = value.disabled.filter((name): name is string => typeof name === "string");
    if (value.settings && typeof value.settings === "object") state.settings = value.settings as State["settings"];
    if (value.failures && typeof value.failures === "object") state.failures = value.failures as State["failures"];
    if (value.installed && typeof value.installed === "object") state.installed = value.installed;
    if (value.revisions && typeof value.revisions === "object" && !Array.isArray(value.revisions)) {
      state.revisions = Object.fromEntries(Object.entries(value.revisions).filter(([, hash]) => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash)));
    }
    if (value.keys && typeof value.keys === "object") state.keys = value.keys;
    return state;
  } catch {
    return emptyState();
  }
}

/** Every file in a folder (relative paths, sorted), for a Claude part's fingerprint. */
function filesIn(folder: string, base = folder): string[] {
  let entries: import("node:fs").Dirent[];
  try { entries = readdirSync(folder, { withFileTypes: true }); } catch { return []; }
  return entries.flatMap((entry) => {
    const path = join(folder, entry.name);
    return entry.isDirectory() ? filesIn(path, base) : entry.isFile() ? [relative(base, path).split(sep).join("/")] : [];
  }).sort();
}

/**
 * Every file under `folder` with its lstat signature, sorted; null when anything in it is not a plain folder or file. A link
 * fails: `folderHash` reads through it, and its target can change with nothing in the folder moving (catalog folders have none).
 */
function plainSignature(folder: string, base = folder): string[] | null {
  const lines: string[] = [];
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) { const inner = plainSignature(path, base); if (!inner) return null; lines.push(...inner); continue; }
    if (!entry.isFile()) return null;
    const stat = lstatSync(path);
    lines.push(`${relative(base, path).split(sep).join("/")}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`);
  }
  return lines.sort();
}

const installRecord = (name: string) => z.object({
  whiteboardEnablement: z.unknown().optional(),
  disabled: z.array(z.string()).optional(),
  installed: z.object({ [name]: z.string() }),
  revisions: z.object({ [name]: z.string().regex(/^[0-9a-f]{64}$/) }),
});

const releaseInstalls = { "botling.report": installRecord("botling.report"), "botling.whiteboard": installRecord("botling.whiteboard") };

function officialInstallSource(name: string, source: string): boolean {
  const prefix = `https://github.com/${OFFICIAL.owner}/${OFFICIAL.repo}/tree/`;
  return source.startsWith(prefix) && /^[0-9a-f]{40}$/.test(source.slice(prefix.length, prefix.length + 40))
    && source.slice(prefix.length + 40) === `/${name}`;
}

/** A Claude plugin folder is portable only if it also declares contributes.skills. */
export interface PluginSkillRoot { plugin: string; root: string; claude: boolean; claudeOnly?: true }

export class PluginRegistry {
  plugins: InstalledPlugin[] = [];
  /** Folders that look like plugins but could not be read, with why. */
  problems: Record<string, string[]> = {};
  /** Bumps whenever a plugin's files, its on/off state or its settings change. */
  revision = 0;
  /** A plugin broke or said something: the main bot's chat shows it. */
  onNotice: (text: string) => void = () => {};
  /** A plugin broke (its check failed, it threw on load): Maintainer should fix it. */
  onBroken: (plugin: string, problem: string) => void = () => {};
  /** A plugin's version changed on disk, with the version it had. */
  onUpdated: (plugin: InstalledPlugin, from: string) => void = () => {};
  /** Entries of a plugin's `contributes` this Botling skips (`InstalledPlugin.skipped`), when they change: the log says so. */
  onSkipped: (plugin: string, skipped: string[]) => void = () => {};
  /** A plugin of the library has a name a new plugin could not take (a dot, or the reserved `botling`): said once per name, the plugin stays. */
  onNameWarning: (plugin: string, warning: string) => void = () => {};
  /** Anything that matters changed (`revision` moved). */
  onChanged: () => void = () => {};
  /** A non-built-in plugin was added or edited on disk outside user-initiated store installs/removals. */
  onPluginWritten: (name: string) => void = () => {};

  /** An externally installed report package contributes its skill only from a verified snapshot of the approved, official release (Plugins.reportSnapshot). */
  reportSkillRoot: () => string | null = () => null;

  private state: State;
  /** What `onSkipped` last said for each plugin. */
  private reportedSkips: Record<string, string[]> = {};
  /** The names `onNameWarning` already said. */
  private warnedNames = new Set<string>();
  private fingerprints: Record<string, string> = {};
  /** Each Claude part's content hash, by the fingerprint it was taken at (`claudeContents`). */
  private claudeContents = new Map<string, { fingerprint: string; hash: string }>();
  /** Each plugin's skill folders (`skillRoots`), by the fingerprint they were read at. */
  private skillFolders = new Map<string, { fingerprint: string; roots: Omit<PluginSkillRoot, "plugin">[] }>();
  private reportedProblems: Record<string, string[]> = {};
  private crashes = new Map<string, number[]>();
  /** Web parts the chat page loaded without trouble (1.x's `lastGood`), and what was last handed to it. */
  private lastGood = new Map<string, WebSpec>();
  private lastSent = new Map<string, WebSpec>();
  /** What `revisionVerified` last found for each plugin, by the stat signature of its folder (so a rescan does not hash it again). */
  private revisionChecks = new Map<string, { folder: string; signature: string; sha: string; ok: boolean }>();
  private scanned = false;
  private suppressWriteNotice = false;
  /** The plugin kernel holding each enabled plugin's contributions (kernel step 1; kernel-list.ts). */
  readonly contributionKernel = new ContributionKernel();

  /** The newer builds of shipped plugins pushed into `overrides` (none: the shipped copies always run). */
  // A verified catalog copy of Cards supplies defaults at the same priority as its shipped copy.
  private externalDefaultCards = false;
  readonly pushedCopies: PushedCopies | null;

  /** Why a pushed copy of a built-in plugin was ignored or dropped (overrides.ts): said in the log. What the first scan found is said when this is set. */
  set onPushedNote(say: (text: string) => void) { this.pushedNote = say; for (const text of this.startupNotes.splice(0)) say(text); }
  private pushedNote: (text: string) => void = () => {};
  private startupNotes: string[] = [];

  /**
   * `builtIns`: the folder of the plugins shipped with the app (none in some tests). `overrides`: where newer builds of them may be pushed
   * (`<core data>/builtin-overrides`, overrides.ts; none: nothing is looked at). `developerMode`: a pushed copy runs only while this says
   * true (the app's developer mode); the default says false.
   */
  constructor(readonly library: string, private readonly stateFile: string, readonly secrets: SecretStore, readonly builtIns: string | null = null, overrides: string | null = null, developerMode: () => boolean = () => false) {
    this.pushedCopies = overrides && builtIns ? new PushedCopies(overrides, (text) => { if (this.scanned) this.pushedNote(text); else this.startupNotes.push(text); }, developerMode) : null;
    this.state = readState(stateFile);
    this.rescan();
  }

  plugin(name: string) {
    return this.plugins.find((plugin) => plugin.manifest.name === name);
  }

  private saveState() {
    writeFileAtomic(this.stateFile, swiftPrettyJSON(this.state));
  }

  private bump() {
    this.revision++;
    this.onChanged();
  }

  // ------------------------------------------------------------------------------------------
  // Changing

  setEnabled(name: string, enabled: boolean) {
    // Save the new delivery generation atomically with the switch, even when the host is down.
    if (name === "botling.whiteboard" && !enabled && !this.state.disabled.includes(name)) {
      this.state.whiteboardEnablement = randomUUID();
    }
    this.state.disabled = this.state.disabled.filter((other) => other !== name);
    if (!enabled) this.state.disabled.push(name);
    // Turning it back on gives a broken plugin another try.
    if (enabled) delete this.state.failures[name];
    this.saveState();
    this.rescan(true);
  }

  setting(plugin: string, key: string): JSONValue | null {
    return this.state.settings[plugin]?.[key] ?? this.plugin(plugin)?.manifest.ccb?.contributes?.settings?.[key]?.default ?? null;
  }

  set(plugin: string, key: string, value: JSONValue) {
    (this.state.settings[plugin] ??= {})[key] = value;
    this.saveState();
    this.bump();
  }

  /** A plugin binds one of its commands to `key` (null: none), in place of its manifest's (`keybindings.set`). */
  setCommandKey(plugin: string, command: string, key: string | null) {
    (this.state.keys ??= {})[plugin] = { ...this.state.keys[plugin], [command]: key };
    this.saveState();
    this.bump();
  }

  /** The keys plugins set for their own commands, by plugin then command (null: no key). */
  commandKeyOverrides(): Record<string, Record<string, string | null>> {
    return this.state.keys ?? {};
  }

  async setSecret(plugin: string, key: string, value: string | null) {
    await this.secrets.set(plugin, key, value);
    this.bump();
  }

  /** The plugin broke (a program part failed to load, or kept crashing; its web part threw): off until its files change. */
  markFailed(name: string, message: string) {
    if (this.state.failures[name]?.fingerprint === this.fingerprints[name]) return;
    this.state.failures[name] = { message, fingerprint: this.fingerprints[name] ?? "" };
    this.saveState();
    this.rescan(true);
    const shown = this.plugin(name) ? title(this.plugin(name)!.manifest) : name;
    if (this.usingPrevious(name)) this.onNotice(`Plugin "${shown}": the new version failed; using the previous version and handed it to Maintainer: ${message}`);
    else this.onNotice(`Plugin "${shown}" failed and was disabled for now: ${message}`);
    this.onBroken(name, message);
  }

  /** The chat page loaded this web part without trouble: the one to fall back to (`markLoaded`). */
  markLoaded(name: string) {
    const spec = this.lastSent.get(name);
    if (spec) this.lastGood.set(name, spec);
  }

  /** A broken plugin (not turned off by you) whose last good web part still runs. */
  private usingPrevious(name: string): boolean {
    const plugin = this.plugin(name);
    return !!plugin?.failure && !this.state.disabled.includes(name) && this.lastGood.has(name);
  }

  /**
   * Every web part the chat page runs (`webSpecs`): those of plugins that are on, and for a broken one
   * you did not turn off, the last version that loaded.
   */
  webSpecs(): WebSpec[] {
    return this.plugins.flatMap((plugin): WebSpec[] => {
      const name = plugin.manifest.name;
      if (this.state.disabled.includes(name)) return [];
      if (plugin.failure) {
        const previous = this.lastGood.get(name);
        return previous ? [{ ...previous, settings: this.resolvedSettings(plugin) }] : [];
      }
      const web = plugin.manifest.ccb?.web;
      if (!web) return [];
      let source: string;
      try { source = readFileSync(join(plugin.folder, web), "utf8"); } catch { return []; }
      const spec: WebSpec = {
        name, version: plugin.manifest.version, source, styles: [...(plugin.manifest.ccb?.styles ?? [])],
        settings: this.resolvedSettings(plugin), commands: (plugin.manifest.ccb?.contributes?.commands ?? []).map((command) => ({ ...command })),
        ...(plugin.builtIn ? { builtIn: true } : {}),
      };
      this.lastSent.set(name, spec);
      return [spec];
    });
  }

  /**
   * One of a web part's files for the chat page: a stylesheet its manifest names, or a font or picture
   * in the folder of one (what a stylesheet loads relative to itself). Never anything else in the folder.
   */
  webFile(name: string, path: string): { path: string; type: string } | null {
    const plugin = this.plugin(name);
    if (!plugin || this.state.disabled.includes(name)) return null;
    const styles = (plugin.manifest.ccb?.styles ?? []).map((style) => normalize(style));
    const wanted = normalize(path);
    if (wanted.startsWith("..") || wanted.startsWith(sep) || wanted.split(sep).some((part) => part.startsWith("."))) return null;
    const type = WEB_FILE_TYPES[extname(wanted).toLowerCase()];
    if (!type) return null;
    const listed = styles.includes(wanted);
    const beside = styles.some((style) => {
      const folder = dirname(style);
      return (folder === "." || wanted.startsWith(folder + sep)) && extname(wanted).toLowerCase() !== ".css";
    });
    if (!listed && !beside) return null;
    try {
      const real = realpathSync(join(plugin.folder, wanted));
      const root = realpathSync(plugin.folder);
      if (!real.startsWith(root + sep) || !statSync(real).isFile()) return null;
      return { path: real, type };
    } catch {
      return null;
    }
  }

  /** A program part threw or brought the host down: the third time in 10 minutes it is turned off; a load failure at once. */
  recordHostFailure(name: string, message: string, fatal = false, now = Date.now()) {
    if (!this.plugin(name)) return;
    const recent = [...(this.crashes.get(name) ?? []).filter((at) => now - at < 600_000), now];
    this.crashes.set(name, recent);
    if (fatal || recent.length >= 3) {
      this.crashes.delete(name);
      this.markFailed(name, message);
    }
  }

  /**
   * A fetched plugin goes into the library (replacing one of the same name it installed before). `verifiedSha256`: the folder hash the
   * catalog check verified (plugin-store.ts); with it, a library copy of a built-in plugin keeps the built-in's rights while its files hash
   * to exactly that (`revisionVerified`); without it (any other install) the copy is an ordinary library plugin.
   */
  noteInstalled(name: string, source: string, verifiedSha256?: string | null) {
    (this.state.installed ??= {})[name] = source;
    if (verifiedSha256 && /^[0-9a-f]{64}$/.test(verifiedSha256)) (this.state.revisions ??= {})[name] = verifiedSha256;
    else if (this.state.revisions) delete this.state.revisions[name];
    delete this.state.failures[name];
    this.saveState();
    this.suppressWriteNotice = true;
    try { this.rescan(true); } finally { this.suppressWriteNotice = false; }
  }

  /** The folder hash the catalog check recorded for this plugin's installed copy (`noteInstalled`); null: none. */
  revisionOf(name: string): string | null {
    return this.state.revisions && Object.hasOwn(this.state.revisions, name) ? this.state.revisions[name]! : null;
  }

  /** Where a library plugin was installed from (the catalog, git, a folder), whichever copy runs; null: the library's own. */
  installedSource(name: string): string | null {
    return this.state.installed?.[name] ?? null;
  }

  /** Read enablement, installation source and revision from one persisted record at the point of use. */
  reportInstallMatches(revision: string): boolean {
    return this.installedRelease("botling.report", revision) !== null;
  }

  whiteboardInstallGeneration(revision: string): string | null {
    const state = this.installedRelease("botling.whiteboard", revision);
    if (!state) return null;
    return state.whiteboardEnablement === undefined ? "initial" : z.string().uuid().safeParse(state.whiteboardEnablement).data ?? null;
  }

  private installedRelease(name: "botling.report" | "botling.whiteboard", revision: string) {
    const folder = join(this.library, name);
    try {
      const state = releaseInstalls[name].parse(JSON.parse(readFileSync(this.stateFile, "utf8")));
      const plugin = this.plugin(name);
      return !!plugin?.enabled && !plugin.builtIn && plugin.folder === folder
        && !(this.builtIns && lstatSync(join(this.builtIns, name), { throwIfNoEntry: false }))
        && !state.disabled?.includes(name) && state.revisions[name] === revision
        && officialInstallSource(name, state.installed[name] ?? "")
        && this.revisionVerified(name, folder, false, revision) ? state : null;
    } catch { return null; }
  }

  /** Only a fresh destination or the unchanged, enabled external release that was offered may be written. */
  acceptsMigratedInstall(name: string, expectedRevision: string | null): boolean {
    if (this.state.disabled.includes(name) || (this.builtIns && lstatSync(join(this.builtIns, name), { throwIfNoEntry: false }))) return false;
    const target = join(this.library, name);
    const plugin = this.plugin(name);
    if (!expectedRevision) return !plugin && !lstatSync(target, { throwIfNoEntry: false }) && !this.installedSource(name);
    if (!plugin?.enabled || plugin.builtIn || plugin.folder !== target || this.revisionOf(name) !== expectedRevision) return false;
    return officialInstallSource(name, this.installedSource(name) ?? "") && this.revisionVerified(name, target);
  }

  /** An installed plugin was removed from the library: its record goes (its settings stay, for a later install). */
  noteRemoved(name: string) {
    if (this.state.installed) delete this.state.installed[name];
    if (this.state.revisions) delete this.state.revisions[name];
    delete this.state.failures[name];
    this.saveState();
    this.suppressWriteNotice = true;
    try { this.rescan(true); } finally { this.suppressWriteNotice = false; }
  }

  /**
   * Whether the library copy at `folder` is the catalog-verified update of a built-in plugin: the hash recorded when it was installed
   * (`revisions`) equals the folder's hash now. Fails closed (no record, unreadable folder, a link in it, any difference: false). The folder is
   * hashed again only when a file's dev:ino, size, mtime or ctime moved.
   */
  revisionVerified(name: string, folder: string, snapshot = false, sha = this.revisionOf(name)): boolean {
    if (!sha) return false;
    let signature: string;
    try {
      // The folder itself and everything in it must be plain folders and files (no link anywhere), else not verified.
      const lines = lstatSync(folder).isDirectory() ? plainSignature(folder) : null;
      if (!lines) return false;
      signature = lines.join("|");
    } catch {
      return false;
    }
    const known = this.revisionChecks.get(snapshot ? name + ":snapshot" : name);
    if (known && known.folder === folder && known.signature === signature && known.sha === sha) return known.ok;
    let ok = false;
    try { ok = folderHash(folder) === sha; } catch { ok = false; }
    this.revisionChecks.set(snapshot ? name + ":snapshot" : name, { folder, signature, sha, ok });
    return ok;
  }

  // ------------------------------------------------------------------------------------------
  // Reading

  private resolvedSettings(plugin: InstalledPlugin): Record<string, JSONValue> {
    const settings: Record<string, JSONValue> = {};
    for (const [key, setting] of Object.entries(plugin.manifest.ccb?.contributes?.settings ?? {})) {
      if (setting.secret) continue;
      settings[key] = this.state.settings[plugin.manifest.name]?.[key] ?? setting.default ?? null;
    }
    return settings;
  }

  /** Called before dispatching the granted external host spec. Only the verified official
   * replacement may receive legacy data. Record completion with the settings in one write. */
  prepareCatchup(spec: HostSpec, snapshotHash: string) {
    const name = "botling.catchup";
    if (spec.name !== name || this.state.catchupDataUpgraded || !this.acceptsMigratedInstall(name, snapshotHash)) return;
    const imported = catchupUpgrade(dirname(this.stateFile));
    const settings = { ...imported, ...this.state.settings[name] };
    const next: State = { ...this.state, catchupDataUpgraded: true, settings: { ...this.state.settings, [name]: settings } };
    writeFileAtomic(this.stateFile, swiftPrettyJSON(next));
    this.state = next;
    for (const key of Object.keys(imported)) {
      if (Object.hasOwn(spec.settings, key)) spec.settings[key] = settings[key]!;
    }
  }

  /** Every enabled plugin's program part, for the plugin host; each keeps data in `<dataRoot>/<name>/`. */
  hostSpecs(dataRoot: string): HostSpec[] {
    return this.plugins.flatMap((plugin) => {
      const host = plugin.manifest.ccb?.host;
      if (!plugin.enabled || plugin.failure || !host) return [];
      const settings = this.resolvedSettings(plugin);
      // The program part (never a page) gets the secrets too.
      for (const [key, setting] of Object.entries(plugin.manifest.ccb?.contributes?.settings ?? {})) {
        if (setting.secret) settings[key] = this.secrets.get(plugin.manifest.name, key);
      }
      return [{
        name: plugin.manifest.name, version: plugin.manifest.version, main: join(plugin.folder, host), dir: plugin.folder,
        fingerprint: this.fingerprints[plugin.manifest.name] ?? "", settings, storageDir: join(dataRoot, plugin.manifest.name),
        ...(plugin.builtIn ? { appDataDir: dirname(dataRoot) } : {}),
      }];
    });
  }

  /**
   * The component tokens in effect (`contributes.componentTokens`): for each plugin that is on and not broken, the set its own setting
   * chooses, cleaned (Web/src/component-tokens.ts), merged in plugin-name order (the later name wins a clash). `{}` when no plugin gives any.
   */
  componentTokens(): Record<string, string> {
    const merged: Record<string, string> = {};
    for (const plugin of [...this.plugins].sort((a, b) => (a.manifest.name < b.manifest.name ? -1 : a.manifest.name > b.manifest.name ? 1 : 0))) {
      const tokens = plugin.manifest.ccb?.contributes?.componentTokens;
      if (!tokens || !plugin.enabled || plugin.failure) continue;
      const chosen = this.resolvedSettings(plugin)[tokens.setting];
      if (typeof chosen !== "string" || !Object.hasOwn(tokens.sets, chosen)) continue;
      Object.assign(merged, cleanTokens(tokens.sets[chosen]));
    }
    return cleanTokens(merged);
  }

  /** The settings a page may see (never secrets: only whether each is set). */
  settingsView(plugin: InstalledPlugin): { key: string; type: string; title: string; options: string[]; value: JSONValue; secret: boolean; set: boolean; hidden?: true; default?: boolean | number | string | null }[] {
    const values = this.resolvedSettings(plugin);
    return Object.entries(plugin.manifest.ccb?.contributes?.settings ?? {}).map(([key, setting]) => ({
      key, type: setting.type, title: setting.title, options: setting.options ?? [], secret: !!setting.secret,
      value: setting.secret ? null : values[key] ?? null,
      set: setting.secret ? this.secrets.has(plugin.manifest.name, key) : true,
      ...(setting.hidden ? { hidden: true as const } : {}),
      ...(!setting.secret && setting.default !== undefined && (setting.default === null || typeof setting.default !== "object") ? { default: setting.default as boolean | number | string | null } : {}),
    }));
  }

  /**
   * The Claude parts (`ccb.claude`, a Claude Code plugin folder) of enabled plugins, each with a hash of what its files hold
   * (1.x's `claudeStamp`: a session started with a different hash has older skills, agents or MCP servers; a file written
   * again with the same bytes, or a change outside the Claude part, leaves it as it was) and its MCP tools
   * (`mcp__plugin_<name>_<server>` for each server in `<claude>/.mcp.json`, <name> being its plugin.json name; bots use them
   * without asking, as in 1.x). The one reading `agentContributions()` (agent-contributions.ts) builds on.
   */
  claudeParts(): { plugin: string; dir: string; hash: string; mcpTools: string[] }[] {
    return this.plugins.flatMap((plugin) => {
      const claude = plugin.manifest.ccb?.claude;
      if (!plugin.enabled || plugin.failure || !claude) return [];
      const print = this.fingerprints[plugin.manifest.name] ?? "";
      let known = this.claudeContents.get(plugin.manifest.name);
      if (!known || known.fingerprint !== print) {
        const folder = join(plugin.folder, claude);
        const hasher = createHash("sha256");
        for (const file of filesIn(folder)) {
          hasher.update(`${claude}/${file}`).update("\0");
          try { hasher.update(readFileSync(join(folder, file))); } catch { /* gone meanwhile */ }
          hasher.update("\0");
        }
        known = { fingerprint: print, hash: hasher.digest("hex") };
        this.claudeContents.set(plugin.manifest.name, known);
      }
      const read = (file: string): Record<string, unknown> | null => {
        try { const value = JSON.parse(readFileSync(join(plugin.folder, claude, file), "utf8")); return value && typeof value === "object" && !Array.isArray(value) ? value : null; } catch { return null; }
      };
      const declared = read(join(".claude-plugin", "plugin.json"))?.name;
      const name = typeof declared === "string" && declared ? declared : plugin.manifest.name;
      const mcp = read(".mcp.json");
      const servers = !mcp ? null : mcp.mcpServers && typeof mcp.mcpServers === "object" && !Array.isArray(mcp.mcpServers) ? mcp.mcpServers as Record<string, unknown> : mcp;
      return [{ plugin: plugin.manifest.name, dir: join(plugin.folder, claude), hash: known.hash, mcpTools: servers ? Object.keys(servers).sort().map((server) => `mcp__plugin_${name}_${server}`) : [] }];
    });
  }

  /**
   * The folders that hold the skills (folders with a SKILL.md) of enabled plugins: a Claude part's `skills/` and
   * `contributes.skills`, those that are there, in the plugins' order. `claude`: inside the Claude part (`ccb.claude`), which
   * Claude already loads with --plugin-dir. Read again only when a plugin's fingerprint (its package.json among it) changes,
   * since it is asked for on every message (agentStamp): a folder counts once it held a skill when it was read; skills added
   * to a folder already listed need nothing new (engines read the folder itself).
   */
  skillRoots(): PluginSkillRoot[] {
    return this.plugins.flatMap((plugin) => {
      if (!plugin.enabled || plugin.failure) return [];
      if (!plugin.builtIn && plugin.manifest.name === "botling.report") {
        const root = this.reportSkillRoot();
        return root ? [{ plugin: plugin.manifest.name, root, claude: false }] : [];
      }
      const print = this.fingerprints[plugin.manifest.name] ?? "";
      let known = this.skillFolders.get(plugin.manifest.name);
      if (!known || known.fingerprint !== print) {
        let roots: Omit<PluginSkillRoot, "plugin">[] = [];
        try {
          const raw = JSON.parse(readFileSync(join(plugin.folder, "package.json"), "utf8"));
          const read = readManifest(raw, diskFolder(plugin.folder));
          const declared = (read.format === "botling" ? raw.botling : raw.ccb)?.contributes?.skills;
          const portable = typeof declared === "string" && insidePlugin(declared) ? posix.normalize(declared).replace(/\/+$/, "") : null;
          for (const part of read.contributions) {
            if (part.kind !== "agent") continue;
            const claude = part.claude;
            const dirs = new Set(part.skills.map((skill) => dirname(skill.dir)));
            for (const dir of dirs) {
              const inClaude = !!claude && (dir === claude || dir.startsWith(`${claude}/`));
              roots.push({
                root: join(plugin.folder, dir), claude: inClaude,
                ...(inClaude && portable !== dir ? { claudeOnly: true } : {}),
              });
            }
          }
        } catch { roots = []; }
        known = { fingerprint: print, roots };
        this.skillFolders.set(plugin.manifest.name, known);
      }
      return known.roots.map((entry) => ({ plugin: plugin.manifest.name, ...entry }));
    });
  }

  /** The secrets of each enabled plugin that name an `env` (their MCP servers read them), by plugin. */
  secretEnvironments(): { plugin: string; env: Record<string, string> }[] {
    const out: { plugin: string; env: Record<string, string> }[] = [];
    for (const plugin of this.plugins) {
      if (!plugin.enabled) continue;
      const env: Record<string, string> = {};
      for (const [key, setting] of Object.entries(plugin.manifest.ccb?.contributes?.settings ?? {})) {
        const value = setting.secret && setting.env ? this.secrets.get(plugin.manifest.name, key) : null;
        if (setting.env && value) env[setting.env] = value;
      }
      if (Object.keys(env).length) out.push({ plugin: plugin.manifest.name, env });
    }
    return out;
  }

  /** Panels from enabled plugins with a web part, in order. */
  panels(): { plugin: InstalledPlugin; panel: PluginPanel }[] {
    return this.plugins.flatMap((plugin) => (plugin.enabled && !plugin.failure && plugin.manifest.ccb?.web ? (plugin.manifest.ccb.contributes?.panels ?? []).map((panel) => ({ plugin, panel })) : []));
  }

  /** A plugin's web part, as module text (for its sandboxed panel frame), with its non-secret settings. */
  webPart(name: string): { source: string; settings: Record<string, JSONValue> } | null {
    const plugin = this.plugin(name);
    const web = plugin?.manifest.ccb?.web;
    if (!plugin || !plugin.enabled || plugin.failure || !web) return null;
    try {
      return { source: readFileSync(join(plugin.folder, web), "utf8"), settings: this.resolvedSettings(plugin) };
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------------------------------------
  // Watching

  /** What decides whether a plugin reloads: its manifest and the files it names (`fingerprint`). */
  static fingerprint(folder: string, manifest: PluginManifest): string {
    const files = ["package.json", manifest.ccb?.web, manifest.ccb?.host, ...(manifest.ccb?.styles ?? [])].filter((file): file is string => !!file);
    if (manifest.ccb?.claude) files.push(...filesIn(join(folder, manifest.ccb.claude)).map((file) => `${manifest.ccb!.claude}/${file}`));
    return files.map((file) => {
      try {
        const stat = statSync(join(folder, file));
        return `${file}:${stat.mtimeMs / 1000}:${stat.size}`;
      } catch {
        return `${file}:0:-1`;
      }
    }).join("|");
  }

  /** Reads every plugin again; true (and `onChanged`) when anything that matters changed. */
  rescan(force = false): boolean {
    const found = new Map<string, InstalledPlugin>();
    const problems: Record<string, string[]> = {};
    const prints: Record<string, string> = {};
    const folders: { name: string; folder: string; builtIn: boolean }[] = [];
    for (const [root, builtIn] of [[this.builtIns, true], [this.library, false]] as const) {
      if (!root) continue;
      try { folders.push(...readdirSync(root).filter((name) => !name.startsWith(".")).sort().map((name) => ({ name, folder: join(root, name), builtIn }))); } catch { /* no library yet */ }
    }
    for (const { name, folder: shippedFolder, builtIn } of folders) {
      if (!existsSync(join(shippedFolder, "package.json"))) continue;
      // A newer build of a shipped plugin pushed into the overrides folder runs in its place (overrides.ts); every other folder is read as it is.
      let folder = shippedFolder;
      let pushed: InstalledPlugin["pushed"];
      if (builtIn && this.pushedCopies) {
        // The shipped manifest is read only when a stamp is there (the plugin check walks the folder: not at every scan for every plugin).
        const copy = this.pushedCopies.find(name, shippedFolder);
        if (copy) { folder = copy.folder; pushed = { shippedVersion: copy.shippedVersion, pushedAt: copy.pushedAt }; }
      }
      // The folder it is read from decides the name rule, never the name the manifest claims.
      const loaded = loadPlugin(folder, builtIn ? "builtIn" : "library");
      if (loaded.ok) {
        const manifest = loaded.manifest;
        // Both Botling and the library have it: the library's copy runs only at the built-in's version or a newer one (versions.ts).
        const shipped = found.get(manifest.name);
        // The catalog's update of a built-in plugin, its files still what the catalog check verified: it keeps the built-in's rights.
        const revision = !isMigratedName(manifest.name) && !builtIn && !!shipped?.builtIn && libraryCopyWins(manifest.version, shipped.manifest.version) && this.revisionVerified(manifest.name, folder);
        const nameWarning = builtIn || revision ? null : presentNameWarning(manifest.name);
        if (nameWarning && !this.warnedNames.has(manifest.name)) { this.warnedNames.add(manifest.name); this.onNameWarning(manifest.name, nameWarning); }
        const print = PluginRegistry.fingerprint(folder, manifest);
        if (!builtIn && shipped?.builtIn && !libraryCopyWins(manifest.version, shipped.manifest.version)) {
          shipped.ignoredLibraryCopy = { folder, version: manifest.version };
          delete this.reportedProblems[name];
          continue;
        }
        prints[manifest.name] = print;
        const failed = this.state.failures[manifest.name];
        const failure = failed && failed.fingerprint === print ? failed.message : null;
        const skipped = skippedContributions(folder);
        if (skipped.length && JSON.stringify(this.reportedSkips[manifest.name] ?? []) !== JSON.stringify(skipped)) this.onSkipped(manifest.name, skipped);
        this.reportedSkips[manifest.name] = skipped;
        found.set(manifest.name, {
          manifest, folder, builtIn: builtIn || revision, failure, enabled: !this.state.disabled.includes(manifest.name) && !failure,
          installedFrom: builtIn ? null : this.state.installed?.[manifest.name] ?? null,
          ...(pushed ? { pushed } : {}),
          ...(!builtIn && shipped?.builtIn ? { replacesBuiltIn: shipped.manifest.version } : {}),
          ...(skipped.length ? { skipped } : {}),
        });
        delete this.reportedProblems[name];
      } else {
        problems[name] = loaded.problems;
        // A plugin that was fine before keeps running its last version.
        const old = this.plugins.find((plugin) => plugin.folder === folder);
        if (old) {
          // A built-in's catalog update keeps the built-in's rights only while its files are still the verified ones (L-008):
          // its folder changed and broke the check, so what a host restart loads from it is not what was verified.
          const kept = old.builtIn && old.replacesBuiltIn && !this.revisionVerified(old.manifest.name, folder) ? { ...old, builtIn: false } : old;
          found.set(old.manifest.name, kept);
          prints[old.manifest.name] = this.fingerprints[old.manifest.name] ?? "";
        }
        if (JSON.stringify(this.reportedProblems[name]) !== JSON.stringify(loaded.problems)) {
          this.reportedProblems[name] = loaded.problems;
          if (this.scanned) this.onBroken(name, "Check failed: " + loaded.problems.join("; "));
        }
      }
    }
    // Built-in plugins first, then the library's, each by name.
    const sorted = [...found.values()].sort((a, b) => Number(a.builtIn) !== Number(b.builtIn) ? Number(b.builtIn) - Number(a.builtIn)
      : a.manifest.name < b.manifest.name ? -1 : a.manifest.name > b.manifest.name ? 1 : 0);
    const cards = found.get("botling.cards");
    const externalDefaultCards = !!cards && !cards.builtIn && cards.folder === join(this.library, "botling.cards")
      && typeof cards.installedFrom === "string" && officialInstallSource("botling.cards", cards.installedFrom)
      && this.revisionVerified("botling.cards", cards.folder);
    const changed = force || externalDefaultCards !== this.externalDefaultCards || JSON.stringify(prints) !== JSON.stringify(this.fingerprints) || JSON.stringify(sorted) !== JSON.stringify(this.plugins)
      || JSON.stringify(problems) !== JSON.stringify(this.problems);
    const written: string[] = [];
    for (const plugin of sorted) {
      const old = this.plugins.find((candidate) => candidate.manifest.name === plugin.manifest.name);
      if (old && old.manifest.version !== plugin.manifest.version) this.onUpdated(plugin, old.manifest.version);
      if (this.scanned && !this.suppressWriteNotice && !plugin.builtIn) {
        const oldPrint = this.fingerprints[plugin.manifest.name];
        if (!old || old.builtIn || prints[plugin.manifest.name] !== oldPrint) written.push(plugin.manifest.name);
      }
    }
    this.externalDefaultCards = externalDefaultCards;
    this.fingerprints = prints;
    this.plugins = sorted;
    this.problems = problems;
    this.scanned = true;
    for (const name of written) this.onPluginWritten(name);
    // A plugin turned off, failed, removed or changed: the kernel takes its contributions back now (newest first).
    if (changed) this.contributions();
    if (changed) this.bump();
    return changed;
  }

  /** Component folders of enabled plugins (`componentFolders`). */
  componentFolders(): string[] {
    return this.plugins.flatMap((plugin) => (plugin.enabled && plugin.manifest.ccb?.contributes?.components ? [join(plugin.folder, plugin.manifest.ccb.contributes.components)] : []));
  }

  /** After ccb-components: ordinary folders in their historical order, then enabled default cards. */
  libraryComponentFolders(): string[] {
    let names: string[] = [];
    try { names = readdirSync(this.library); } catch { /* no library yet */ }
    const ordinary = names.filter(name => !name.startsWith(".") && name !== "ccb-components"
      && !(this.externalDefaultCards && name === "botling.cards")).sort();
    const roots = ordinary.map(name => join(this.library, name, "components"));
    const cards = this.externalDefaultCards && this.plugin("botling.cards");
    if (cards && cards.enabled && cards.manifest.ccb?.contributes?.components) {
      roots.push(join(cards.folder, cards.manifest.ccb.contributes.components));
    }
    return [...roots, ...this.builtInComponentFolders()];
  }

  /** Component folders of enabled built-in plugins (botling.cards'): the component library reads them after the library's own. */
  builtInComponentFolders(): string[] {
    return this.plugins.flatMap((plugin) => (plugin.builtIn && plugin.enabled && plugin.manifest.ccb?.contributes?.components ? [join(plugin.folder, plugin.manifest.ccb.contributes.components)] : []));
  }

  /**
   * What enabled plugins contribute, read again from each package.json (`readManifest`: `botling`, or
   * `ccb` as it works today), held by the plugin kernel: each plugin's entries are registrations of its instance, and the
   * list is read back from them (a copy, in the same order as before the kernel).
   */
  contributions(): Contribution[] {
    const enabled = this.plugins.filter((plugin) => plugin.enabled && !plugin.failure).map((plugin) => {
      let contributions: Contribution[] = [];
      try { contributions = readManifest(JSON.parse(readFileSync(join(plugin.folder, "package.json"), "utf8")), diskFolder(plugin.folder)).contributions; } catch { /* none */ }
      return { name: plugin.manifest.name, contributions, version: this.fingerprints[plugin.manifest.name] ?? "" };
    });
    return structuredClone(this.contributionKernel.reconcile(enabled));
  }

  /**
   * What enabled plugins contribute, with the keys their program parts set for their own commands
   * (`keybindings.set`, including `null` unbinds) in place of their manifests'.
   */
  effectiveContributions(): Contribution[] {
    const set = this.commandKeyOverrides();
    const list = this.contributions();
    const declared = new Set(list.flatMap((entry) => (entry.kind === "command" ? [`${entry.plugin}\u0000${entry.id}`] : [])));
    const kept = list.filter((entry) => !(entry.kind === "keybinding" && set[entry.plugin] && Object.hasOwn(set[entry.plugin]!, entry.command)));
    for (const [plugin, keys] of Object.entries(set)) {
      for (const [command, key] of Object.entries(keys)) {
        if (key && declared.has(`${plugin}\u0000${command}`)) kept.push({ kind: "keybinding", plugin, command, key });
      }
    }
    return kept;
  }

  /** The read-only queries the Maintainer may ask (ADR-006 M2), with their input schemas. */
  inspectQueries() {
    return listInspectQueries();
  }

  /** Runs one read-only introspection query (introspect.ts): validated input, JSON out, nothing written, no secrets. */
  inspect(query: string, input: unknown, context: InspectContext = { themeCss: null }): InspectResult {
    return runInspect(this, query, input, context);
  }

  /** Checks a folder without adding it (for installs). */
  static check(folder: string): string[] {
    return checkPlugin(folder);
  }
}

/** The entries of a loaded plugin's `contributes` this Botling skips, with why (readManifest's problems; none: all of it loads). */
function skippedContributions(folder: string): string[] {
  try {
    const read = readManifest(JSON.parse(readFileSync(join(folder, "package.json"), "utf8")), diskFolder(folder));
    return read.format ? read.problems.slice(0, 50) : [];
  } catch {
    return [];
  }
}
