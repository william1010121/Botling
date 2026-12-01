// Schemas and implementations for the sessions API methods.
import type { SESSIONS_API } from "../../../contract/plugin-api/sessions";
import type { Handlers } from "./types";

export const sessionsHandlers = {} satisfies Handlers<typeof SESSIONS_API>;
