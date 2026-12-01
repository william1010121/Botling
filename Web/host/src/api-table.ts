// The plugin host API's method table lives in desktop/src/contract/plugin-api-table.ts (the core may not import `Web/`). The
// host takes only TYPES from it, so this file is type-only on purpose: a value import would put zod and every schema into
// the plugin host's bundle (out/host/host.mjs) for nothing, since the client does not validate (the core checks every ask).
export type { ApiArgs, ApiMethodName, ApiParams, ApiResult } from "../../../desktop/src/contract/plugin-api-table";
