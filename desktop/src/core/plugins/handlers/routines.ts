// The handlers of the `routines` area's table methods (contract/plugin-api/routines.ts): one function per method, `(world, data) => result`, run once the
// request passed the row's params, permission and shipped checks. Empty until the area moves from the `case`s of ../requests.ts.
import type { ROUTINES_API } from "../../../contract/plugin-api/routines";
import type { Handlers } from "./types";

export const routinesHandlers: Handlers<typeof ROUTINES_API> = {};
