// Schemas and implementations for the secrets API methods.
import type { SECRETS_API } from "../../../contract/plugin-api/secrets";
import type { Handlers } from "./types";

export const secretsHandlers = {} satisfies Handlers<typeof SECRETS_API>;
