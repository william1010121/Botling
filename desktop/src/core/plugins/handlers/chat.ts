// The handlers of the `chat` area's table methods (contract/plugin-api/chat.ts): one function per method, `(world, data) => result`, run once the
// request passed the row's params, permission and shipped checks. Empty until the area moves from the `case`s of ../requests.ts.
import type { CHAT_API } from "../../../contract/plugin-api/chat";
import type { Handlers } from "./types";

export const chatHandlers: Handlers<typeof CHAT_API> = {};
