// Schemas and implementations for the notes API methods.
import type { NOTES_API } from "../../../contract/plugin-api/notes";
import type { Handlers } from "./types";

export const notesHandlers = {} satisfies Handlers<typeof NOTES_API>;
