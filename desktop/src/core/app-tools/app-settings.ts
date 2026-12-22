// app_settings (user decision 2026-12-20): the developer project's head reads and changes every one of the user's app
// settings, permission switches included, while developer mode is on. No confirmation and no list of allowed keys (the
// user's choice); the only gate is developer mode plus the developer project, checked when the tool is listed and again
// at every call (CS-02, CS-12). A change goes the Settings page's own way (`AppSettingsPort.change` is the core's
// `changeSetting`: the same validation, settings.json, and the `settings.updated` every window and consumer follows).
import { SettingsChange, type SettingsView } from "../../contract/views-settings";
import { ignore } from "../error-text";
import type { ToolCaller } from "../note-tools";
import { appSettingsMcpTool } from "./registry";
import { APP_RESTART_BOT_TOOL, appRestartBotTool, type RestartBotPort } from "./restart-bot";
import type { TabMcpTool } from "./tab-tools";

export const APP_SETTINGS_TOOL = "app_settings";

/** What the developer project's bot is given (bot-options.ts): the gate, read now, the Settings page's change, and app_restart_bot's. */
export interface AppSettingsPort extends RestartBotPort {
  /** This bot is the developer project and developer mode is on, now (a throw or false refuses). */
  allowed(): boolean;
  view(): SettingsView;
  change(change: SettingsChange): SettingsView;
}

const REFUSED = "app_settings is only for the developer project's bot while Developer mode is on; Developer mode is off now or this bot is not the developer project.";

/** The tool as every engine lists it: no `workers`, so a worker's list never has it (`tabMcpTools(…, true)`). */
export function appSettingsTool(): TabMcpTool {
  return appSettingsMcpTool();
}

/** The bot's extra tools with app_settings and app_restart_bot added while it is allowed (the head lists them at its start). */
export function withAppSettings(tools: TabMcpTool[], allowed: boolean): TabMcpTool[] {
  return allowed ? [...tools, appSettingsTool(), appRestartBotTool()] : tools;
}

/** The extra tools' stamp with those two in it: a change of the gate restarts the head before its next message. */
export function appSettingsStamp(stamp: string | undefined, allowed: boolean): string | undefined {
  return allowed ? `${stamp ?? ""}+${APP_SETTINGS_TOOL}+${APP_RESTART_BOT_TOOL}` : stamp;
}

function allowedNow(port: AppSettingsPort | undefined): port is AppSettingsPort {
  try { return !!port && port.allowed() === true; } catch { return false; }
}

/** zod's first problems, on one line. */
function reason(error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }): string {
  return error.issues.slice(0, 3).map((issue) => `${issue.path.map(String).join(".") || "change"}: ${issue.message}`).join("; ");
}

/**
 * One Settings page change from the tool's `change`. Its `value` is JSON text (the schema types it a string): parsed first, so
 * "null" is null and "true" is true, then taken as the bare string (a path, a model id, "light"). A value an engine sent
 * unstringified is taken as it is.
 */
function parseChange(raw: unknown): SettingsChange {
  if (raw === undefined || raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("action change needs change: {key, value}, one Settings page change.");
  }
  const value = (raw as { value?: unknown }).value;
  const candidates: unknown[] = [];
  if (typeof value === "string") {
    // Not JSON is expected: the bare string below is then the only candidate.
    try { candidates.push(JSON.parse(value)); } catch (error) { ignore("app-settings: value is not JSON", error); }
  }
  candidates.push(value);
  let first: Parameters<typeof reason>[0] | undefined;
  for (const candidate of candidates) {
    const parsed = SettingsChange.safeParse({ ...raw, value: candidate });
    if (parsed.success) return parsed.data;
    first ??= parsed.error;
  }
  throw new Error(`Invalid settings change: ${first ? reason(first) : "no value"}`);
}

/** Runs one app_settings call (workers.ts `botTool`). */
export function runAppSettings(args: Record<string, unknown>, caller: ToolCaller, port: AppSettingsPort | undefined): unknown {
  if (caller !== "coordinator") throw new Error(`${REFUSED} Workers never have it.`);
  if (!allowedNow(port)) throw new Error(REFUSED);
  if (args.action === "read") return { settings: port.view() };
  if (args.action !== "change") throw new Error("action must be read or change.");
  const change = parseChange(args.change);
  // No await since `allowedNow`: the change is made under the check just passed (CS-02).
  const settings = port.change(change);
  return { changed: change.key, settings };
}
