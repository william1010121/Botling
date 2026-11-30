// The handlers of the `replyTags` area's table methods (contract/plugin-api/replyTags.ts): one function per method, `(world, data) => result`, run once the
// request passed the row's params, permission and shipped checks. Empty until the area moves from the `case`s of ../requests.ts.
import type { REPLY_TAGS_API } from "../../../contract/plugin-api/replyTags";
import type { Handlers } from "./types";

export const replyTagsHandlers: Handlers<typeof REPLY_TAGS_API> = {};
