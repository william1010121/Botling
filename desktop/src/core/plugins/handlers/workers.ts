// The handlers of the `workers` area's table methods (contract/plugin-api/workers.ts): one function per method, `(world, data) => result`, run once the
// request passed the row's params, permission and shipped checks. Empty until the area moves from the `case`s of ../requests.ts.
import type { WORKERS_API } from "../../../contract/plugin-api/workers";
import type { Handlers } from "./types";

export const workersHandlers: Handlers<typeof WORKERS_API> = {};
