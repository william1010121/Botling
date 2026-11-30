// The handlers of the `ui` area's table methods (contract/plugin-api/ui.ts): one function per method, `(world, data) => result`, run once the
// request passed the row's params, permission and shipped checks. Empty until the area moves from the `case`s of ../requests.ts.
import type { UI_API } from "../../../contract/plugin-api/ui";
import type { Handlers } from "./types";

export const uiHandlers: Handlers<typeof UI_API> = {};
