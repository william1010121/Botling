// The handlers of the `workspace` area's table methods (contract/plugin-api/workspace.ts): one function per method, `(world, data) => result`, run once the
// request passed the row's params, permission and shipped checks. Empty until the area moves from the `case`s of ../requests.ts.
import type { WORKSPACE_API } from "../../../contract/plugin-api/workspace";
import type { Handlers } from "./types";

export const workspaceHandlers: Handlers<typeof WORKSPACE_API> = {};
