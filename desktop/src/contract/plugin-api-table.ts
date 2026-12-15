// The schema-free plugin host API descriptors. One file per area in ./plugin-api/ (the areas of core/plugins/app-features.ts); the handlers are in
// core/plugins/handlers/<area>.ts. An area with no rows yet is an empty stub: its methods are still `case`s of `requested`.
import { BOTS_API } from "./plugin-api/bots";
import { CHAT_API } from "./plugin-api/chat";
import { SESSIONS_API } from "./plugin-api/sessions";
import { NOTES_API } from "./plugin-api/notes";
import { ROUTINES_API } from "./plugin-api/routines";
import { USAGE_API } from "./plugin-api/usage";
import { PLUGINS_API } from "./plugin-api/plugins";
import { APP_API } from "./plugin-api/app";
import { STUDIO_API } from "./plugin-api/studio";
import { WORKSPACE_API } from "./plugin-api/workspace";
import { APPROVALS_API } from "./plugin-api/approvals";
import { CARDS_API } from "./plugin-api/cards";
import { SETTINGS_API } from "./plugin-api/settings";
import { SECRETS_API } from "./plugin-api/secrets";
import { UI_API } from "./plugin-api/ui";
import { WORKERS_API } from "./plugin-api/workers";
import { CONTENT_API } from "./plugin-api/content";
import { ENGINES_API } from "./plugin-api/engines";
import { KEYBINDINGS_API } from "./plugin-api/keybindings";
import { HOOKS_API } from "./plugin-api/hooks";
import { REPLY_TAGS_API } from "./plugin-api/replyTags";
import { LIVE_API } from "./plugin-api/live";
import type { ApiAccess } from "./plugin-api/define";

export { CARDS_ACCESS } from "./plugin-api/cards";
export type { ApiAccess } from "./plugin-api/define";
/** What `live.watch` answers (the host's `api.live`), for Web/host, which may import only this file of the contract. */
export type { LiveProgress, LiveReading } from "./live-source";

/** The rows by area. Each area's keys start with `<area>.` (so no two areas can hold the same method). */
export const PLUGIN_API_AREAS = {
  bots: BOTS_API,
  chat: CHAT_API,
  sessions: SESSIONS_API,
  notes: NOTES_API,
  routines: ROUTINES_API,
  usage: USAGE_API,
  plugins: PLUGINS_API,
  app: APP_API,
  studio: STUDIO_API,
  workspace: WORKSPACE_API,
  approvals: APPROVALS_API,
  cards: CARDS_API,
  settings: SETTINGS_API,
  secrets: SECRETS_API,
  ui: UI_API,
  workers: WORKERS_API,
  content: CONTENT_API,
  engines: ENGINES_API,
  keybindings: KEYBINDINGS_API,
  hooks: HOOKS_API,
  replyTags: REPLY_TAGS_API,
  live: LIVE_API,
} as const;

type Areas = typeof PLUGIN_API_AREAS;
export type ApiMethodName = { [A in keyof Areas]: keyof Areas[A] }[keyof Areas];

/** A method declared here takes precedence over a remaining `case` of `requested`. */
export const PLUGIN_API_TABLE = Object.assign(
  {},
  BOTS_API,
  CHAT_API,
  SESSIONS_API,
  NOTES_API,
  ROUTINES_API,
  USAGE_API,
  PLUGINS_API,
  APP_API,
  STUDIO_API,
  WORKSPACE_API,
  APPROVALS_API,
  CARDS_API,
  SETTINGS_API,
  SECRETS_API,
  UI_API,
  WORKERS_API,
  CONTENT_API,
  ENGINES_API,
  KEYBINDINGS_API,
  HOOKS_API,
  REPLY_TAGS_API,
  LIVE_API,
) as Record<ApiMethodName, ApiAccess>;

// Types only. The host may use these signatures without loading the core's schemas.
export type { ApiArgs, ApiParams, ApiResult } from "../core/plugins/handlers";

/** The row of a method name that came from a plugin (data): an own key of the table only, never `constructor` or `__proto__` (CS-01). */
export function apiMethod(name: string): ApiAccess | undefined {
  return Object.hasOwn(PLUGIN_API_TABLE, name) ? PLUGIN_API_TABLE[name as ApiMethodName] : undefined;
}
