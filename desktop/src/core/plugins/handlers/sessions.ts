// The handlers of the `sessions` area's table methods (contract/plugin-api/sessions.ts): one function per method, `(world, data) => result`, run once the
// request passed the row's params, permission and shipped checks. Empty until the area moves from the `case`s of ../requests.ts.
import type { SESSIONS_API } from "../../../contract/plugin-api/sessions";
import type { Handlers } from "./types";

export const sessionsHandlers: Handlers<typeof SESSIONS_API> = {};
