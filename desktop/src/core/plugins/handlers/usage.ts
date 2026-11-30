// The handlers of the `usage` area's table methods (contract/plugin-api/usage.ts): one function per method, `(world, data) => result`, run once the
// request passed the row's params, permission and shipped checks. Empty until the area moves from the `case`s of ../requests.ts.
import type { USAGE_API } from "../../../contract/plugin-api/usage";
import type { Handlers } from "./types";

export const usageHandlers: Handlers<typeof USAGE_API> = {};
