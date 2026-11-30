// The plugin host API's method table (arch-review card P2): each method a plugin may ask of the core is declared ONCE, with its params,
// its result and the access it needs. The core (`core/plugins/requests.ts`) checks and routes a request from this row, and the plugin
// host's client (`Web/host/src/api.ts`) takes its method names, argument types and result types from it (as types only: the host bundle
// does not carry zod). The core may not import `Web/`, so the table lives on its side; `Web/host/src/api-table.ts` re-exports the types.
// One file per area in ./plugin-api/ (the areas of core/plugins/app-features.ts), assembled here once; the handlers are in
// core/plugins/handlers/<area>.ts. An area with no rows yet is an empty stub: its methods are still `case`s of `requested`.
import type { z } from "zod";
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
import type { ApiMethod } from "./plugin-api/define";

export { CARDS_ACCESS } from "./plugin-api/cards";
export type { ApiAccess, ApiMethod } from "./plugin-api/define";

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
} as const;

/** Every method declared so far. A method is in exactly one place: here, or still a `case` of `requested`. */
export const PLUGIN_API_TABLE = {
  ...BOTS_API,
  ...CHAT_API,
  ...SESSIONS_API,
  ...NOTES_API,
  ...ROUTINES_API,
  ...USAGE_API,
  ...PLUGINS_API,
  ...APP_API,
  ...STUDIO_API,
  ...WORKSPACE_API,
  ...APPROVALS_API,
  ...CARDS_API,
  ...SETTINGS_API,
  ...SECRETS_API,
  ...UI_API,
  ...WORKERS_API,
  ...CONTENT_API,
  ...ENGINES_API,
  ...KEYBINDINGS_API,
  ...HOOKS_API,
  ...REPLY_TAGS_API,
} as const;

export type ApiMethodName = keyof typeof PLUGIN_API_TABLE;
/** What the core's handler receives: the params after the schema (the plugin's name included). */
export type ApiParams<M extends ApiMethodName> = z.output<(typeof PLUGIN_API_TABLE)[M]["params"]>;
/** What a plugin's client passes: the params as typed in, without `plugin` and `code` (the client adds both). */
export type ApiArgs<M extends ApiMethodName> = Omit<z.input<(typeof PLUGIN_API_TABLE)[M]["params"]>, "plugin">;
export type ApiResult<M extends ApiMethodName> = z.output<(typeof PLUGIN_API_TABLE)[M]["result"]>;

/** The row of a method name that came from a plugin (data): an own key of the table only, never `constructor` or `__proto__` (CS-01). */
export function apiMethod(name: string): ApiMethod | undefined {
  return Object.hasOwn(PLUGIN_API_TABLE, name) ? PLUGIN_API_TABLE[name as ApiMethodName] : undefined;
}
