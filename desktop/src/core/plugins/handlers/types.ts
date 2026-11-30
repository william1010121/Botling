// The shape of an area's handler map: one function per method of the area's table, typed from its row (a row without a handler does not compile).
import type { z } from "zod";
import type { ApiArea } from "../../../contract/plugin-api/define";
import type { PluginsOptions } from "../types";

export type Handlers<T extends ApiArea> = { [M in keyof T]: (world: PluginsOptions["world"], data: z.output<T[M]["params"]>) => unknown };
