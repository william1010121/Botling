// Schemas and implementations for the plugins API methods.
import type { PLUGINS_API } from "../../../contract/plugin-api/plugins";
import type { Handlers } from "./types";

export const pluginsHandlers = {} satisfies Handlers<typeof PLUGINS_API>;
