// Schemas and implementations for the workspace API methods.
import type { WORKSPACE_API } from "../../../contract/plugin-api/workspace";
import type { Handlers } from "./types";

export const workspaceHandlers = {} satisfies Handlers<typeof WORKSPACE_API>;
