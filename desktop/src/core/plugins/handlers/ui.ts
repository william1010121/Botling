// Schemas and implementations for the ui API methods.
import type { UI_API } from "../../../contract/plugin-api/ui";
import type { Handlers } from "./types";

export const uiHandlers = {} satisfies Handlers<typeof UI_API>;
