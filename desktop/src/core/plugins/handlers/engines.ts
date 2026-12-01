// Schemas and implementations for the engines API methods.
import type { ENGINES_API } from "../../../contract/plugin-api/engines";
import type { Handlers } from "./types";

export const enginesHandlers = {} satisfies Handlers<typeof ENGINES_API>;
