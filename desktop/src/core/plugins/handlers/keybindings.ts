// The handlers of the `keybindings` area's table methods (contract/plugin-api/keybindings.ts): one function per method, `(world, data) => result`, run once the
// request passed the row's params, permission and shipped checks. Empty until the area moves from the `case`s of ../requests.ts.
import type { KEYBINDINGS_API } from "../../../contract/plugin-api/keybindings";
import type { Handlers } from "./types";

export const keybindingsHandlers: Handlers<typeof KEYBINDINGS_API> = {};
