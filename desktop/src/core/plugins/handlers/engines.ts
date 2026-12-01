// The handlers of the `engines` area's table methods (contract/plugin-api/engines.ts): one function per method, `(world, data) => result`, run once the
// request passed the row's params, permission and shipped checks. Empty until the area moves from the `case`s of ../requests.ts.
import type { ENGINES_API } from "../../../contract/plugin-api/engines";
import type { Handlers } from "./types";

export const enginesHandlers: Handlers<typeof ENGINES_API> = {};
