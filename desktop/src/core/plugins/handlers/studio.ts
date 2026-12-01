// The handlers of the `studio` area's table methods (contract/plugin-api/studio.ts): one function per method, `(world, data) => result`, run once the
// request passed the row's params, permission and shipped checks. Empty until the area moves from the `case`s of ../requests.ts.
import type { STUDIO_API } from "../../../contract/plugin-api/studio";
import type { Handlers } from "./types";

export const studioHandlers: Handlers<typeof STUDIO_API> = {};
