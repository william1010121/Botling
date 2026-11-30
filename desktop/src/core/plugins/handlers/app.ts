// The handlers of the `app` area's table methods (contract/plugin-api/app.ts): one function per method, `(world, data) => result`, run once the
// request passed the row's params, permission and shipped checks. Empty until the area moves from the `case`s of ../requests.ts.
import type { APP_API } from "../../../contract/plugin-api/app";
import type { Handlers } from "./types";

export const appHandlers: Handlers<typeof APP_API> = {};
