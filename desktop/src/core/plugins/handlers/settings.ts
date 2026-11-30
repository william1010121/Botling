// The handlers of the `settings` area's table methods (contract/plugin-api/settings.ts): one function per method, `(world, data) => result`, run once the
// request passed the row's params, permission and shipped checks. Empty until the area moves from the `case`s of ../requests.ts.
import type { SETTINGS_API } from "../../../contract/plugin-api/settings";
import type { Handlers } from "./types";

export const settingsHandlers: Handlers<typeof SETTINGS_API> = {};
