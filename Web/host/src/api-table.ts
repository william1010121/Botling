import { PLUGIN_API_AREAS, type ApiArgs, type ApiMethodName, type ApiResult } from "../../../desktop/src/contract/plugin-api-table";
import type { JSONValue } from "./api-types";
import type { BotlingApi } from "./api-types-botling";

export type { ApiArgs, ApiMethodName, ApiParams, ApiResult } from "../../../desktop/src/contract/plugin-api-table";

type Request = (method: string, args?: Record<string, JSONValue>) => Promise<unknown>;
type Member<M, A extends string> = M extends `${A}.${infer Name}` ? Name : never;
type TableClient = {
  [A in keyof typeof PLUGIN_API_AREAS]: {
    [M in Extract<keyof (typeof PLUGIN_API_AREAS)[A], ApiMethodName> as Member<M, A>]:
      (args: ApiArgs<M>) => Promise<ApiResult<M>>;
  };
};

export function clientFor(request: Request) {
  const routes = new Map<string, (args?: Record<string, JSONValue>) => Promise<unknown>>();
  const areaNames = Object.keys(PLUGIN_API_AREAS) as (keyof typeof PLUGIN_API_AREAS)[];
  const areas = areaNames.map((area) => [
    area,
    Object.fromEntries(Object.keys(PLUGIN_API_AREAS[area]).map((method) => {
      const send = (args?: Record<string, JSONValue>) => request(method, args);
      routes.set(method, send);
      return [method.slice(area.length + 1), send];
    })),
  ] as const);
  const client = Object.fromEntries(areas) as TableClient;

  return {
    client,
    request: ((method, args) => routes.get(method)?.(args) ?? request(method, args)) satisfies Request,
    extend(api: BotlingApi): BotlingApi {
      for (const [area, members] of areas) {
        if (Object.keys(members).length === 0) continue;
        // Existing members adapt positional arguments or replies. Their requests use the same table-backed routes.
        Object.assign(api, { [area]: { ...members, ...api[area] } });
      }
      return api;
    },
  };
}
