// Schemas and implementations for the usage API methods.
import type { USAGE_API } from "../../../contract/plugin-api/usage";
import type { Handlers } from "./types";

export const usageHandlers = {} satisfies Handlers<typeof USAGE_API>;
