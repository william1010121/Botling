// The shape of an area's handler map: one function per method of the area's table, typed from its row (a row without a handler does not compile).
import type { z } from "zod";
import type { ApiArea } from "../../../contract/plugin-api/define";
import type { InstalledPlugin } from "../registry";
import type { RequestHost } from "../requests";
import type { PluginWorld } from "../types";

interface HandlerContext {
  readonly host: RequestHost;
  readonly plugin: InstalledPlugin;
}

export type Handler<P> = (world: PluginWorld, data: P, context: HandlerContext) => unknown;

export type Handlers<T extends ApiArea> = { [M in keyof T]: Handler<z.output<T[M]["params"]>> };
