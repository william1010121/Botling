// Merges command handlers into one table, keyed by command type. No Electron import: tests drive it with plain objects.
import type { WebContents } from "electron";
import type { Command } from "../../contract";
import type { CommandHandlers } from "./context";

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
