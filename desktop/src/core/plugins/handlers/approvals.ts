// The handlers of the `approvals` area's table methods (contract/plugin-api/approvals.ts): one function per method, `(world, data) => result`, run once the
// request passed the row's params, permission and shipped checks. Empty until the area moves from the `case`s of ../requests.ts.
import type { APPROVALS_API } from "../../../contract/plugin-api/approvals";
import type { Handlers } from "./types";

export const approvalsHandlers: Handlers<typeof APPROVALS_API> = {};
