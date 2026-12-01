// The handlers of the `bots` area's table methods (contract/plugin-api/bots.ts): one function per method, `(world, data) => result`, run once the
// request passed the row's params, permission and shipped checks. Empty until the area moves from the `case`s of ../requests.ts.
import type { BOTS_API } from "../../../contract/plugin-api/bots";
import type { Handlers } from "./types";

export const botsHandlers: Handlers<typeof BOTS_API> = {};
