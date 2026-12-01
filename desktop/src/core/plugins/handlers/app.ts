// Schemas and implementations for the app API methods.
import type { APP_API } from "../../../contract/plugin-api/app";
import type { Handlers } from "./types";

export const appHandlers = {} satisfies Handlers<typeof APP_API>;
