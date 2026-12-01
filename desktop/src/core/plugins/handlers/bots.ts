// Schemas and implementations for the bots API methods.
import type { BOTS_API } from "../../../contract/plugin-api/bots";
import type { Handlers } from "./types";

export const botsHandlers = {} satisfies Handlers<typeof BOTS_API>;
