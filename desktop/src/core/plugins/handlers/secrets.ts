// The handlers of the `secrets` area's table methods (contract/plugin-api/secrets.ts): one function per method, `(world, data) => result`, run once the
// request passed the row's params, permission and shipped checks. Empty until the area moves from the `case`s of ../requests.ts.
import type { SECRETS_API } from "../../../contract/plugin-api/secrets";
import type { Handlers } from "./types";

export const secretsHandlers: Handlers<typeof SECRETS_API> = {};
