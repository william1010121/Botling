// The handlers of the `plugins` area's table methods (contract/plugin-api/plugins.ts): one function per method, `(world, data) => result`, run once the
// request passed the row's params, permission and shipped checks. Empty until the area moves from the `case`s of ../requests.ts.
import type { PLUGINS_API } from "../../../contract/plugin-api/plugins";
import type { Handlers } from "./types";

export const pluginsHandlers: Handlers<typeof PLUGINS_API> = {};
