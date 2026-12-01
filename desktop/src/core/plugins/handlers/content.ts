// The handlers of the `content` area's table methods (contract/plugin-api/content.ts): one function per method, `(world, data) => result`, run once the
// request passed the row's params, permission and shipped checks. Empty until the area moves from the `case`s of ../requests.ts.
import type { CONTENT_API } from "../../../contract/plugin-api/content";
import type { Handlers } from "./types";

export const contentHandlers: Handlers<typeof CONTENT_API> = {};
