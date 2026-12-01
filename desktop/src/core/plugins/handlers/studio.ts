// Schemas and implementations for the studio API methods.
import type { STUDIO_API } from "../../../contract/plugin-api/studio";
import type { Handlers } from "./types";

export const studioHandlers = {} satisfies Handlers<typeof STUDIO_API>;
