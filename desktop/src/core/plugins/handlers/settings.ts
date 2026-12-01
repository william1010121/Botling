// Schemas and implementations for the settings API methods.
import type { SETTINGS_API } from "../../../contract/plugin-api/settings";
import type { Handlers } from "./types";

export const settingsHandlers = {} satisfies Handlers<typeof SETTINGS_API>;
