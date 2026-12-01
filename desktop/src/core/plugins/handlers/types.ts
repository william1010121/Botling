// One schema and implementation per method of the area's descriptor table.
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

export interface HandledMethod {
  readonly params: z.ZodType;
  readonly result: z.ZodType;
  readonly run: Handler<never>;
}

export type Handlers<T extends ApiArea> = { [M in keyof T]: HandledMethod };

export function handle<P extends z.ZodType, R extends z.ZodType>(
  params: P, result: R, run: Handler<z.output<P>>,
) {
  return { params, result, run };
}
