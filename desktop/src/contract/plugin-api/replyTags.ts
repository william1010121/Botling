// The `replyTags` area of the plugin host API's method table: no row yet (its methods are still `case`s of core/plugins/requests.ts and
// hand-written members of Web/host/src/api.ts). To move one: declare its rows here, put the handlers in core/plugins/handlers/replyTags.ts, delete the case.
import type { ApiArea } from "./define";

export const REPLY_TAGS_API = {} as const satisfies ApiArea;
