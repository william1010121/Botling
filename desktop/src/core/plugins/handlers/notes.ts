// The handlers of the `notes` area's table methods (contract/plugin-api/notes.ts): one function per method, `(world, data) => result`, run once the
// request passed the row's params, permission and shipped checks. Empty until the area moves from the `case`s of ../requests.ts.
import type { NOTES_API } from "../../../contract/plugin-api/notes";
import type { Handlers } from "./types";

export const notesHandlers: Handlers<typeof NOTES_API> = {};
