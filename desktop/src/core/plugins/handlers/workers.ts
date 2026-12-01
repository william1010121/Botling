// Schemas and implementations for the workers API methods.
import type { WORKERS_API } from "../../../contract/plugin-api/workers";
import type { Handlers } from "./types";

export const workersHandlers = {} satisfies Handlers<typeof WORKERS_API>;
