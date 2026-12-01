// Schemas and implementations for the keybindings API methods.
import type { KEYBINDINGS_API } from "../../../contract/plugin-api/keybindings";
import type { Handlers } from "./types";

export const keybindingsHandlers = {} satisfies Handlers<typeof KEYBINDINGS_API>;
