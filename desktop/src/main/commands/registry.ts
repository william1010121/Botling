// The table of local commands (MAIN_COMMANDS): which handler answers which command type. Only the post handler
// (post.ts) calls `run`, and only after the origin check, the schema check and the RENDERER_COMMANDS check.
import type { WebContents } from "electron";
import type { Command } from "../../contract";
import { appCommands } from "./app";
import { captureCommands } from "./capture";
import type { CommandHandlers, MainCommandContext } from "./context";
import { fileCommands } from "./files";
import { linkCommands } from "./links";

type Handler = (cmd: Command, sender: WebContents, via?: { plugin: string }) => unknown;

export interface MainCommandTable {
  /** Whether a local handler exists for this command type. */
  has(type: string): boolean;
  /** Every command type the table answers. */
  types(): string[];
  /** Runs the handler for `cmd`; a type with none is refused (it never reaches a default). */
  run(cmd: Command, sender: WebContents, via?: { plugin: string }): Promise<unknown>;
}

/** Merges handler groups into one table; a command type given twice is a programming error. A Map: keys come from data (CS-01). */
export function tableOf(groups: readonly CommandHandlers[]): MainCommandTable {
  const handlers = new Map<string, Handler>();
  for (const group of groups) {
    for (const [type, handler] of Object.entries(group)) {
      if (handlers.has(type)) throw new Error(`command ${type} is handled twice`);
      handlers.set(type, handler as Handler);
    }
  }
  return {
    has: (type) => handlers.has(type),
    types: () => [...handlers.keys()],
    async run(cmd, sender, via) {
      const handler = handlers.get(cmd.type);
      if (!handler) throw new Error(`main does not handle ${cmd.type}`);
      return handler(cmd, sender, via);
    },
  };
}

/** The real table: links, files, window captures and app commands. */
export function createMainCommandTable(ctx: MainCommandContext): MainCommandTable {
  const links = linkCommands(ctx);
  return tableOf([links.handlers, fileCommands(ctx, links.ops), captureCommands(ctx), appCommands(ctx)]);
}
