// Schemas and implementations for the approvals API methods.
import type { APPROVALS_API } from "../../../contract/plugin-api/approvals";
import type { Handlers } from "./types";

export const approvalsHandlers = {} satisfies Handlers<typeof APPROVALS_API>;
