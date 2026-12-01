// Schemas and implementations for the content API methods.
import type { CONTENT_API } from "../../../contract/plugin-api/content";
import type { Handlers } from "./types";

export const contentHandlers = {} satisfies Handlers<typeof CONTENT_API>;
