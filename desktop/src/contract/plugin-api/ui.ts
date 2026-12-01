// The `ui` area of the plugin host API's method table: no row yet (its methods are still `case`s of core/plugins/requests.ts and
// hand-written members of Web/host/src/api.ts). To move one: declare its rows here, put the handlers in core/plugins/handlers/ui.ts, delete the case.
import type { ApiArea } from "./define";

export const UI_API = {} as const satisfies ApiArea;
