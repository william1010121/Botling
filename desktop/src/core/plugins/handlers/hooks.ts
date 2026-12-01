// The handlers of the `hooks` area's table methods (contract/plugin-api/hooks.ts): one function per method, `(world, data) => result`, run once the
// request passed the row's params, permission and shipped checks. Empty until the area moves from the `case`s of ../requests.ts.
import type { HOOKS_API } from "../../../contract/plugin-api/hooks";
import type { Handlers } from "./types";

export const hooksHandlers: Handlers<typeof HOOKS_API> = {};
