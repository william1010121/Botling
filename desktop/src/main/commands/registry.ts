// The table of local commands (MAIN_COMMANDS): which handler answers which command type. Only the post handler
// (post.ts) calls `run`, and only after the origin check, the schema check and the RENDERER_COMMANDS check.
import { appCommands } from "./app";
import { captureCommands } from "./capture";
import type { MainCommandContext } from "./context";
import { fileCommands } from "./files";
import { linkCommands } from "./links";
import { tableOf, type MainCommandTable } from "./table";

export type { MainCommandTable } from "./table";

/** The real table: links, files, window captures and app commands. */
export function createMainCommandTable(ctx: MainCommandContext): MainCommandTable {
  const links = linkCommands(ctx);
  return tableOf([links.handlers, fileCommands(ctx, links.ops), captureCommands(ctx), appCommands(ctx)]);
}
