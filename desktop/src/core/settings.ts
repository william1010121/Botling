// settings.json as 1.x keeps it (AppSettings.swift): one global file, each key the Swift property's
// name, optional keys left out for "the default". 2.0 reads and writes the same keys, so a folder
// imported from 1.x keeps its choices. Two differences, on purpose: 2.0 keeps keys it does not know
// (1.x drops them on its next save), and one bad value falls back to its own default instead of the
// whole file. It is written compact, as 1.x's `JSONEncoder` writes it.
//
// Per-bot choices (model, effort, the subagents' model) live in each bot's bot.json (BotStore.swift).
import { readFileSync } from "node:fs";
import { writeFileAtomic } from "./durable/atomic";
import type { SettingsChange, SettingsView } from "../contract";
import { normalizeOverrides } from "../contract/shortcuts";
import { savedLanguage } from "./prompts";
import { changeEngineDefaults, EFFORTS_BY_ENGINE, engineDefaultsFor, seedBotChoices } from "./engine-defaults";
import { specWriters } from "./spec-guard";
import { AGY_WORKERS_FULL_BY_DEFAULT } from "./agent/agy-worker-policy";
import { claudeModelOrNull } from "../contract/claude-model";

export const LANGUAGES = ["en", "zh-Hant"] as const;
/** The component editor's model when none (or a value that is not a Claude model) is saved. */
export const DEFAULT_COMPONENT_EDITOR_MODEL = "sonnet";
/** The Layer 2 in-place chart injector model when none (or an invalid value) is saved. */
export const DEFAULT_CHART_INJECTOR_MODEL = "haiku";
export function chartInjectorModel(raw: RawSettings): string {
  return claudeModelOrNull(raw.chartInjectorModel) ?? DEFAULT_CHART_INJECTOR_MODEL;
}
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const RESULT_PUBLISHING = ["artifactUnlessSensitive", "localOnly", "artifactAlways"] as const;
export const STALL_CHOICES = [5, 10, 15, 30, 60, 0];

export type RawSettings = Record<string, unknown>;

export function readSettings(file: string): RawSettings {
  try {
    const value = JSON.parse(readFileSync(file, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as RawSettings : {};
  } catch {
    return {};
  }
}

export function writeSettings(file: string, settings: RawSettings) {
  writeFileAtomic(file, JSON.stringify(settings));
}

const oneOf = <T extends string>(list: readonly T[], value: unknown): T | null => (typeof value === "string" && (list as readonly string[]).includes(value) ? value as T : null);
const bool = (value: unknown, fallback: boolean) => (typeof value === "boolean" ? value : fallback);
const int = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null);
const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value : null);

/** Codex workers' own choices (`CodexWorkerDefaults`): a tolerant read, an unknown effort is none. */
export function codexWorkerDefaults(value: unknown): { model: string | null; effort: (typeof EFFORTS)[number] | null; fast: boolean | null } {
  const raw = value && typeof value === "object" ? value as Record<string, unknown> : {};
  return { model: text(raw.model), effort: oneOf(EFFORTS, raw.effort), fast: typeof raw.fast === "boolean" ? raw.fast : null };
}

/** What the Settings page shows (every value with its default filled in). */
export function settingsView(raw: RawSettings, systemLanguage: (typeof LANGUAGES)[number] = "en"): SettingsView {
  const size = int(raw.chatAvatarSizeChoice);
  const stall = int(raw.stallReminderMinutes);
  return {
    agyAcpPath: text(raw.agyAcpPath)?.trim() ?? null,
    language: savedLanguage(raw.languageChoice) ?? null,
    effectiveLanguage: savedLanguage(raw.languageChoice) ?? systemLanguage,
    botLook: oneOf(["original", "cute"] as const, raw.botLookChoice) ?? "cute",
    chatAvatarSize: size === null ? null : Math.min(96, Math.max(32, size)),
    appTheme: oneOf(["dark", "light", "system"] as const, raw.appTheme) ?? "dark",
    // Report pages follow the app's look unless one is chosen (an old "dark" chosen before this was left out: it follows the app, dark by default).
    reportTheme: oneOf(["dark", "light", "system"] as const, raw.reportTheme) ?? "system",
    chatStyle: oneOf(["bubble", "board"] as const, raw.chatStyle) ?? "bubble",
    titleBar: oneOf(["auto", "always"] as const, raw.titleBar) ?? "auto",
    rightPanelPinned: bool(raw.rightPanelPinned, false),
    subagentModel: claudeModelOrNull(raw.subagentModelDefault),
    subagentEffort: oneOf(EFFORTS_BY_ENGINE.claude, raw.subagentEffortDefault),
    subagentHourCache: bool(raw.subagentHourCacheChoice, false),
    claudeWorkerLimit: claudeWorkerLimit(raw),
    claudeBypassPermissions: bool(raw.claudeBypassPermissions, false),
    codexBypassPermissions: bool(raw.codexBypassPermissions, false),
    agyBypassPermissions: bool(raw.agyBypassPermissions, false),
    agyPermissionSessions: [],
    codexWorkersFollow: bool(raw.codexWorkersFollow, true),
    codexWorkers: codexWorkerDefaults(raw.codexWorkerChoice),
    agyWorkerModel: text(raw.agyWorkerModelDefault)?.trim().slice(0, 200) ?? null,
    agyWorkerEffort: oneOf(EFFORTS_BY_ENGINE.agy, raw.agyWorkerEffortDefault),
    specWriters: specWriters(raw).slice(0, 50).map((writer) => writer.slice(0, 200)),
    componentEditorModel: claudeModelOrNull(raw.componentEditorModel) ?? DEFAULT_COMPONENT_EDITOR_MODEL,
    engineDefaults: engineDefaultsFor(raw),
    resultPublishing: oneOf(RESULT_PUBLISHING, raw.resultPublishingChoice) ?? "artifactUnlessSensitive",
    stallReminderMinutes: stall !== null && stall >= 0 ? stall : 15,
    rightPanelCollapsed: bool(raw.rightPanelCollapsed, false),
    railCollapsed: bool(raw.railCollapsed, false),
    pinnedBots: [...new Set(readSettingsList(raw.pinnedBots).filter((id) => /^[0-9A-Fa-f-]{36}$/.test(id)).map((id) => id.toUpperCase()))].slice(0, 200),
    idleBots: [...new Set(readSettingsList(raw.idleBots).filter((id) => /^[0-9A-Fa-f-]{36}$/.test(id)).map((id) => id.toUpperCase()))].slice(0, 200),
    pinnedSubBots: [...new Set(readSettingsList(raw.pinnedSubBots).filter((id) => /^[0-9A-Fa-f-]{36}$/.test(id)).map((id) => id.toUpperCase()))].slice(0, 200),
    developerMode: bool(raw.developerMode, false),
    developerProject: typeof raw.developerProjectID === "string" && /^[0-9A-Fa-f-]{36}$/.test(raw.developerProjectID) ? raw.developerProjectID.toUpperCase() : null,
    updateCheck: bool(raw.updateCheckEnabled, true),
    shortcuts: normalizeOverrides(raw.shortcutBindings),
    mainTabs: mainTabs(raw.mainTabs),
    pinnedTabs: pinnedTabs(raw.pinnedTabs),
    botColors: botColors(raw.botColors),
  };
}

/**
 * Settings that became a built-in plugin's, by their settings.json key: what that plugin calls it, and
 * the most it may be (they were whole numbers from 0, and 0 turned a limit off).
 */
const MOVED_TO_PLUGINS: Record<string, { plugin: string; key: string } & ({ type: "number"; max: number } | { type: "boolean" } | { type: "string" })> = {
  pasteCollapseChars: { plugin: "botling.chat-extras", key: "botling.chat-extras.pasteCollapseChars", type: "number", max: 1_000_000 },
  pasteCollapseLines: { plugin: "botling.chat-extras", key: "botling.chat-extras.pasteCollapseLines", type: "number", max: 100_000 },
  worktreesEnabled: { plugin: "botling.git", key: "botling.git.enabled", type: "boolean" },
  worktreeRootChoice: { plugin: "botling.git", key: "botling.git.root", type: "string" },
};

/**
 * On start: each of those still in settings.json goes to its plugin's settings (`set`, plugins.json)
 * and then out of settings.json, so it moves once. A bad value is dropped (the plugin's default).
 */
export function moveSettingsToPlugins(file: string, set: (plugin: string, key: string, value: number | boolean | string) => void): void {
  const raw = readSettings(file);
  const moved = Object.keys(MOVED_TO_PLUGINS).filter((key) => key in raw);
  if (!moved.length) return;
  for (const name of moved) {
    const entry = MOVED_TO_PLUGINS[name];
    if (entry.type === "boolean") {
      if (typeof raw[name] === "boolean") set(entry.plugin, entry.key, raw[name]);
    } else if (entry.type === "string") {
      const value = text(raw[name]);
      if (value !== null) set(entry.plugin, entry.key, value.trim());
    } else {
      const value = int(raw[name]);
      if (value !== null && value >= 0) set(entry.plugin, entry.key, Math.min(value, entry.max));
    }
  }
  // plugins.json first: stopped in between, they move again next time.
  writeSettings(file, Object.fromEntries(Object.entries(raw).filter(([key]) => !moved.includes(key))));
}

/** Shortcuts that became a built-in plugin's command, by their old id in `shortcutBindings`: the command that took them over. */
const MOVED_SHORTCUTS: Record<string, string> = { toggleTerminal: "botling.terminal.toggle" };

/** On start: a key the user chose for such a shortcut becomes the key of the command that replaced it (once; one already chosen for the command wins). */
export function moveShortcutsToPlugins(file: string): void {
  const raw = readSettings(file);
  const saved = raw.shortcutBindings;
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return;
  const bindings = { ...(saved as Record<string, unknown>) };
  const moved = Object.keys(MOVED_SHORTCUTS).filter((id) => id in bindings);
  if (!moved.length) return;
  for (const id of moved) {
    const command = MOVED_SHORTCUTS[id]!;
    if (!(command in bindings) && typeof bindings[id] === "string") bindings[command] = bindings[id];
    delete bindings[id];
  }
  writeSettings(file, { ...raw, shortcutBindings: bindings });
}

/** settings.json's `mainTabs`: each bot's plugin tab (bot ids upper case), what cannot be used left out. */
function mainTabs(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const entries = Object.entries(value as Record<string, unknown>)
    .filter((entry): entry is [string, string] => /^[0-9A-Fa-f-]{36}$/.test(entry[0]) && typeof entry[1] === "string" && entry[1].length > 0 && entry[1].length <= 320);
  return Object.fromEntries(entries.slice(-500).map(([id, tab]) => [id.toUpperCase(), tab]));
}

/** The most tabs one bot keeps pinned. */
const PINNED_TABS_MAX = 30;
/** settings.json's `pinnedTabs`: each bot's pinned plugin tabs (bot ids upper case), what cannot be used left out. */
function pinnedTabs(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string[]> = {};
  for (const [id, list] of Object.entries(value as Record<string, unknown>).slice(-500)) {
    if (!/^[0-9A-Fa-f-]{36}$/.test(id) || !Array.isArray(list)) continue;
    const tabs = [...new Set(list.filter((tab): tab is string => typeof tab === "string" && tab.length > 0 && tab.length <= 320))].slice(0, PINNED_TABS_MAX);
    if (tabs.length) out[id.toUpperCase()] = tabs;
  }
  return out;
}

/** settings.json `botColors`: each bot's settled face colour; a bad entry is dropped. */
function botColors(value: unknown): Record<string, { avatar: string; color: string }> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const entries = Object.entries(value as Record<string, unknown>).filter((entry): entry is [string, { avatar: string; color: string }] => {
    const held = entry[1] as Record<string, unknown> | null;
    return entry[0].length > 0 && entry[0].length <= 200 && !!held && typeof held === "object"
      && typeof held.avatar === "string" && held.avatar.length <= 40 && typeof held.color === "string" && /^#[0-9A-Fa-f]{6}$/.test(held.color);
  });
  return Object.fromEntries(entries.slice(-2_000).map(([id, held]) => [id, { avatar: held.avatar, color: held.color }]));
}

/** One change from the Settings page, as 1.x's setters make it (`Workspace+Settings`). */
export function applySetting(raw: RawSettings, change: SettingsChange): RawSettings {
  const next: RawSettings = { ...raw };
  // The old Flat style is gone: a leftover `chatStyle` that is not "board" (it reads as Bubble) is dropped on the next save.
  if (next.chatStyle !== "board") delete next.chatStyle;
  const set = (key: string, value: unknown) => { if (value === null || value === undefined) delete next[key]; else next[key] = value; };
  switch (change.key) {
    case "agyAcpPath": set("agyAcpPath", change.value?.trim() || null); break;
    case "language": set("languageChoice", change.value); break;
    case "botLook": set("botLookChoice", change.value); break;
    case "chatAvatarSize": set("chatAvatarSizeChoice", change.value === null ? null : Math.min(96, Math.max(32, Math.round(change.value)))); break;
    case "chatStyle": set("chatStyle", change.value === "bubble" ? null : change.value); break;
    case "appTheme": set("appTheme", change.value === "dark" ? null : change.value); break;
    case "reportTheme": set("reportTheme", change.value === "system" ? null : change.value); break;
    case "titleBar": set("titleBar", change.value === "auto" ? null : change.value); break;
    case "rightPanelPinned": set("rightPanelPinned", change.value ? true : null); break;
    case "subagentModel": set("subagentModelDefault", change.value); break;
    case "subagentEffort": set("subagentEffortDefault", change.value); break;
    case "claudeBypassPermissions": set("claudeBypassPermissions", change.value); break;
    case "agyBypassPermissions": set("agyBypassPermissions", change.value); break;
    case "codexBypassPermissions": set("codexBypassPermissions", change.value); break;
    case "subagentHourCache": set("subagentHourCacheChoice", change.value); break;
    case "claudeWorkerLimit": set("claudeWorkerLimit", change.value === null ? null : claudeWorkerLimit({ claudeWorkerLimit: change.value })); break;
    case "codexWorkersFollow": set("codexWorkersFollow", change.value); break;
    case "codexWorkers": {
      const value = { ...(change.value.model ? { model: change.value.model } : {}), ...(change.value.effort ? { effort: change.value.effort } : {}), ...(typeof change.value.fast === "boolean" ? { fast: change.value.fast } : {}) };
      set("codexWorkerChoice", Object.keys(value).length ? value : null);
      break;
    }
    case "defaultEngines": case "defaultPrimaryEngine": case "defaultEngineModel": case "defaultEffort": return changeEngineDefaults(raw, change);
    case "agyWorkerModel": set("agyWorkerModelDefault", change.value?.trim() || null); break;
    // Antigravity takes low, medium or high only; another level is refused (kept as it was).
    case "agyWorkerEffort": if (change.value === null || (EFFORTS_BY_ENGINE.agy as readonly string[]).includes(change.value)) set("agyWorkerEffortDefault", change.value); break;
    case "componentEditorModel": set("componentEditorModel", change.value); break;
    case "resultPublishing": set("resultPublishingChoice", change.value); break;
    case "stallReminderMinutes": set("stallReminderMinutes", change.value); break;
    case "rightPanelCollapsed": set("rightPanelCollapsed", change.value); break;
    case "railCollapsed": set("railCollapsed", change.value); break;
    // 1.x keeps the project when developer mode goes off (`setDeveloperMode(_:project:)`).
    case "developerMode": set("developerMode", change.value); break;
    case "updateCheck": set("updateCheckEnabled", change.value); break;
    case "botColors": set("botColors", botColors(change.value)); break;
    case "shortcuts": { const kept = normalizeOverrides(change.value); set("shortcutBindings", Object.keys(kept).length ? kept : null); break; }
    case "mainTab": {
      const tabs = { ...mainTabs(raw.mainTabs) };
      if (change.value.tab) tabs[change.value.botId.toUpperCase()] = change.value.tab;
      else delete tabs[change.value.botId.toUpperCase()];
      set("mainTabs", Object.keys(tabs).length ? tabs : null);
      break;
    }
    case "pinTab": {
      const pins = pinnedTabs(raw.pinnedTabs);
      const id = change.value.botId.toUpperCase();
      const now = Object.hasOwn(pins, id) ? pins[id]! : [];
      const list = change.value.pinned ? (now.includes(change.value.tab) ? now : [...now, change.value.tab]).slice(0, PINNED_TABS_MAX) : now.filter((tab) => tab !== change.value.tab);
      if (list.length) pins[id] = list; else delete pins[id];
      set("pinnedTabs", Object.keys(pins).length ? pins : null);
      break;
    }
    case "developerProject": if (change.value) set("developerProjectID", change.value.toUpperCase()); break;
    // 1.x keeps the list (an empty one too) once anything was pinned.
    case "pinnedBots": set("pinnedBots", [...new Set(change.value.map((id) => id.toUpperCase()))]); break;
    // The left column's Idle group: only the user sends a bot there (the clock on its row) or brings it back.
    case "idleBots": set("idleBots", [...new Set(change.value.map((id) => id.toUpperCase()))]); break;
    // The header's Sub bots menu: pinned by the user, in the order dragged.
    case "pinnedSubBots": set("pinnedSubBots", [...new Set(change.value.map((id) => id.toUpperCase()))]); break;
  }
  return next;
}

/**
 * What a new head is started with from the app's settings (AgentProcess.swift's environment). Since
 * Phase 4c the subagents' model and the Codex workers' choice are each bot's own (bot.json, seeded from
 * the app's defaults and changed with them, as 1.x); only the hour cache is the app's.
 */
export function launchSettings(raw: RawSettings) {
  // 1.x's `autoApprove` (AppSettings.autoApprovesSafeActions), on unless turned off; settings.json comes over from 1.x as it is.
  return { subagentHourCache: settingsView(raw).subagentHourCache, defaultPrimaryEngine: engineDefaultsFor(raw).primary, autoMode: bool(raw.autoApprove, true),
    claudeBypassPermissions: bool(raw.claudeBypassPermissions, false), codexBypassPermissions: bool(raw.codexBypassPermissions, false), agyBypassPermissions: bool(raw.agyBypassPermissions, false),
    // Antigravity's app-managed workers: the user's explicit choice above when there is one, else AGY_WORKERS_FULL_BY_DEFAULT; a value that is not a boolean is approval.
    agyWorkerBypassPermissions: raw.agyBypassPermissions === undefined || raw.agyBypassPermissions === null ? AGY_WORKERS_FULL_BY_DEFAULT : raw.agyBypassPermissions === true,
    // Hidden (debugging only): "native" gives Claude heads their own Agent tool back instead of app-managed workers.
    claudeWorkers: claudeWorkersMode(raw), claudeWorkerLimit: claudeWorkerLimit(raw),
    // Which models' app-managed workers may write spec/ (spec-guard.ts); bot heads are not restricted.
    specWriters: specWriters(raw),
    // Extra folders every app-managed Claude worker may use (`--add-dir`), so a `cd` into a worktree there sticks (settings.json `workerExtraDirs`).
    workerExtraDirs: workerExtraDirs(raw),
    // Per-engine provider backend feature flag (Botling 4 Phase 1B-1: default "legacy" everywhere).
    engineBackends: engineBackends(raw) };
}

/**
 * settings.json's `workerExtraDirs`: absolute folders every app-managed Claude worker also gets as `--add-dir` (default none).
 * Claude Code keeps a Bash `cd` only inside its working folders; worktrees outside the project (the external work drive)
 * would snap back after every command. Not a UI setting: only the user's own edit of settings.json writes it.
 */
export function workerExtraDirs(raw: RawSettings): string[] {
  const value = (raw as Record<string, unknown>).workerExtraDirs;
  if (!Array.isArray(value)) return [];
  const dirs = value.filter((entry): entry is string => typeof entry === "string" && entry.trim().startsWith("/") && !/[\u0000-\u001f]/.test(entry)).map((entry) => entry.trim().replace(/\/+$/, "") || "/");
  return [...new Set(dirs)].slice(0, 20);
}

/** settings.json's `claudeWorkerLimit`: how many Claude workers of one bot may be at work at once (1–16; default 4); more wait for a slot. */
export function claudeWorkerLimit(raw: RawSettings): number {
  const value = (raw as Record<string, unknown>).claudeWorkerLimit;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? Math.min(value, 16) : 4;
}

/**
 * settings.json's `orchestrationPlugin` (M7-O04): "builtin" (the default, and anything that is not a plugin name) is the rules plugin
 * Botling ships, pinned; another value is the name of a plugin whose rules.json the user chose. Back to "builtin" (or the key removed)
 * is the one step back to the shipped rules, with no bot in it. No `SettingsChange` writes this key: only the user's own edit of
 * settings.json does, so no bot, plugin or project can choose another set.
 */
export function orchestrationPlugin(raw: RawSettings): string {
  const value = (raw as Record<string, unknown>).orchestrationPlugin;
  return typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value) && value !== "botling.orchestration" ? value : "builtin";
}

/** settings.json's `orchestrationPluginSha256`: the sha256 (64 lowercase hex) of the chosen plugin's rules.json the user named with it; else null, and no chosen plugin is used. */
export function orchestrationPluginSha256(raw: RawSettings): string | null {
  const value = (raw as Record<string, unknown>).orchestrationPluginSha256;
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value) ? value : null;
}

/** settings.json's hidden `claudeWorkers`:"app" (default: every Claude subagent is an app-managed worker) or "native". */
export function claudeWorkersMode(raw: RawSettings): "app" | "native" {
  return (raw as Record<string, unknown>).claudeWorkers === "native" ? "native" : "app";
}

/** What Codex workers start on with the app's choice applied (`appliedCodexWorkerDefaults`): following
 * Codex's config, nothing of the app's. */
export function appliedCodexWorkers(raw: RawSettings): { model: string | null; effort: string | null; fast: boolean | null } {
  const view = settingsView(raw);
  return view.codexWorkersFollow ? { model: null, effort: null, fast: null } : view.codexWorkers;
}

/** `CodexWorkerDefaults` as bot.json keeps it (`codexWorkers`): nil values left out, none at all: no key. */
export function codexWorkersJSON(value: { model: string | null; effort: string | null; fast: boolean | null }): Record<string, unknown> | undefined {
  const json = { ...(value.model ? { model: value.model } : {}), ...(value.effort ? { effort: value.effort } : {}), ...(typeof value.fast === "boolean" ? { fast: value.fast } : {}) };
  return Object.keys(json).length ? json : undefined;
}

/**
 * The app's engine defaults written into a new bot's bot.json before it is made (1.x's
 * `seedEngineDefaults`): the subagents' model when the app names one, the Codex workers' choice when it
 * is not "follow Codex's config".
 */
export function seedEngineDefaults(raw: RawSettings, setSetting: (key: string, value: unknown) => void) {
  const model = settingsView(raw).subagentModel;
  if (model) setSetting("subagentModel", model);
  const effort = settingsView(raw).subagentEffort;
  if (effort) setSetting("subagentEffort", effort);
  const workers = codexWorkersJSON(appliedCodexWorkers(raw));
  if (workers) setSetting("codexWorkers", workers);
  const view = settingsView(raw);
  if (view.agyWorkerModel) setSetting("agyWorkerModel", view.agyWorkerModel);
  if (view.agyWorkerEffort) setSetting("agyWorkerEffort", view.agyWorkerEffort);
  // Engines, primary, models and effort (Settings → Engines and models).
  seedBotChoices(raw, setSetting);
}

/** A list of strings in settings.json (`ignoredWaiting`). */
export function readSettingsList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

export type EngineBackend = "legacy" | "t3";
export type EngineBackendKey = "claude" | "codex" | "agy";
export type EngineBackends = Record<EngineBackendKey, EngineBackend>;
export interface EngineBackendOptions {
  env?: Record<string, string | undefined>;
  packaged?: boolean;
}

const ENGINE_BACKEND_KEYS: readonly EngineBackendKey[] = ["claude", "codex", "agy"];
const ENGINE_BACKEND_KEY_SET: ReadonlySet<string> = new Set(ENGINE_BACKEND_KEYS);

function isEngineBackend(value: unknown): value is EngineBackend {
  return value === "legacy" || value === "t3";
}

function isPackagedRuntime(): boolean {
  return Boolean(process.versions.electron && !(process as { defaultApp?: boolean }).defaultApp);
}

function applyBackendSpec(target: EngineBackends, spec: unknown): void {
  if (isEngineBackend(spec)) {
    for (const key of ENGINE_BACKEND_KEYS) target[key] = spec;
    return;
  }
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return;
  const record = spec as Record<string, unknown>;
  for (const key of ENGINE_BACKEND_KEYS) {
    if (!Object.hasOwn(record, key)) continue;
    const value = record[key];
    if (isEngineBackend(value)) target[key] = value;
  }
}

function applyBackendEnvOverride(target: EngineBackends, rawEnv: string | undefined): void {
  if (typeof rawEnv !== "string") return;
  const trimmed = rawEnv.trim();
  if (!trimmed) return;
  if (isEngineBackend(trimmed)) {
    applyBackendSpec(target, trimmed);
    return;
  }
  if (trimmed.startsWith("{")) {
    try {
      applyBackendSpec(target, JSON.parse(trimmed));
    } catch {
      // Fail closed on malformed JSON.
    }
    return;
  }
  for (const part of trimmed.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (ENGINE_BACKEND_KEY_SET.has(key) && isEngineBackend(value)) {
      target[key as EngineBackendKey] = value;
    }
  }
}

/**
 * Per-engine backend feature flag (`settings.json` `engineBackend`: global `"legacy" | "t3"` or
 * per-engine `{ claude?, codex?, agy? }`). Defaults to `"legacy"` on missing/invalid entries.
 * Honors `BOTLING_ENGINE_BACKEND` only when unpackaged.
 */
export function engineBackends(raw: RawSettings, options: EngineBackendOptions = {}): EngineBackends {
  const result: EngineBackends = { claude: "legacy", codex: "legacy", agy: "legacy" };
  if (raw && typeof raw === "object" && Object.hasOwn(raw, "engineBackend")) {
    applyBackendSpec(result, raw.engineBackend);
  }
  const packaged = options.packaged ?? isPackagedRuntime();
  if (!packaged) {
    const env = options.env ?? process.env;
    applyBackendEnvOverride(result, env.BOTLING_ENGINE_BACKEND);
  }
  return result;
}

/** Stamp entries for a bot's active engine(s), included in `pluginStamp` so backend switches trigger a deferred head restart. */
export function engineBackendStamp(
  raw: RawSettings,
  engines: readonly EngineBackendKey[],
  options?: EngineBackendOptions,
): string[] {
  const backends = engineBackends(raw, options);
  return [...new Set(engines)].sort().map((engine) => `engine-backend:${engine}=${backends[engine]}`);
}
