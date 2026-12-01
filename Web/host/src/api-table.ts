import { PLUGIN_API_TABLE, type ApiArgs, type ApiMethodName, type ApiResult, type PLUGIN_API_AREAS } from "../../../desktop/src/contract/plugin-api-table";
import type { JSONValue } from "./api-types";
import type { BotlingApi } from "./api-types-botling";

export type { ApiArgs, ApiMethodName, ApiParams, ApiResult } from "../../../desktop/src/contract/plugin-api-table";

type Request = (method: string, args?: Record<string, JSONValue>) => Promise<unknown>;
type Calls = { [M in ApiMethodName]: (args: ApiArgs<M>) => Promise<ApiResult<M>> };

export function clientFor(request: Request) {
  return Object.fromEntries<unknown>(Object.keys(PLUGIN_API_TABLE).map((method) => [
    method, async (args?: Record<string, JSONValue>) => request(method, args),
  ] as const)) as Calls;
}

/** Public members with positional signatures still adapt arguments and results. */
export function addTableMethods(api: BotlingApi, calls: Calls): BotlingApi {
  for (const [method, call] of Object.entries(calls)) {
    const [area, member] = method.split(".");
    const target = api[area as keyof typeof PLUGIN_API_AREAS];
    if (!Object.hasOwn(target, member)) Object.assign(target, { [member]: call });
  }
  return api;
}
