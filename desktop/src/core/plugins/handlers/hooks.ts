// Schemas and implementations for the hooks API methods.
import type { HOOKS_API } from "../../../contract/plugin-api/hooks";
import type { Handlers } from "./types";

export const hooksHandlers = {} satisfies Handlers<typeof HOOKS_API>;
