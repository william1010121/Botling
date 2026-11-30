// Every area's handlers, assembled once for requests.ts. A method is in exactly one area (its name starts with `<area>.`).
import type { ApiMethodName, ApiParams } from "../../../contract/plugin-api-table";
import type { PluginsOptions } from "../types";
import { botsHandlers } from "./bots";
import { chatHandlers } from "./chat";
import { sessionsHandlers } from "./sessions";
import { notesHandlers } from "./notes";
import { routinesHandlers } from "./routines";
import { usageHandlers } from "./usage";
import { pluginsHandlers } from "./plugins";
import { appHandlers } from "./app";
import { studioHandlers } from "./studio";
import { workspaceHandlers } from "./workspace";
import { approvalsHandlers } from "./approvals";
import { cardsHandlers } from "./cards";
import { settingsHandlers } from "./settings";
import { secretsHandlers } from "./secrets";
import { uiHandlers } from "./ui";
import { workersHandlers } from "./workers";
import { contentHandlers } from "./content";
import { enginesHandlers } from "./engines";
import { keybindingsHandlers } from "./keybindings";
import { hooksHandlers } from "./hooks";
import { replyTagsHandlers } from "./replyTags";

/** One handler per method of the whole table: a row in any area with no handler here does not compile. */
export const TABLE_HANDLERS: { [M in ApiMethodName]: (world: PluginsOptions["world"], data: ApiParams<M>) => unknown } = {
  ...botsHandlers,
  ...chatHandlers,
  ...sessionsHandlers,
  ...notesHandlers,
  ...routinesHandlers,
  ...usageHandlers,
  ...pluginsHandlers,
  ...appHandlers,
  ...studioHandlers,
  ...workspaceHandlers,
  ...approvalsHandlers,
  ...cardsHandlers,
  ...settingsHandlers,
  ...secretsHandlers,
  ...uiHandlers,
  ...workersHandlers,
  ...contentHandlers,
  ...enginesHandlers,
  ...keybindingsHandlers,
  ...hooksHandlers,
  ...replyTagsHandlers,
};

export const HANDLER_AREAS = {
  bots: botsHandlers,
  chat: chatHandlers,
  sessions: sessionsHandlers,
  notes: notesHandlers,
  routines: routinesHandlers,
  usage: usageHandlers,
  plugins: pluginsHandlers,
  app: appHandlers,
  studio: studioHandlers,
  workspace: workspaceHandlers,
  approvals: approvalsHandlers,
  cards: cardsHandlers,
  settings: settingsHandlers,
  secrets: secretsHandlers,
  ui: uiHandlers,
  workers: workersHandlers,
  content: contentHandlers,
  engines: enginesHandlers,
  keybindings: keybindingsHandlers,
  hooks: hooksHandlers,
  replyTags: replyTagsHandlers,
} as const;
