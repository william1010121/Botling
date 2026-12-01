// The plugins API rows. Add matching handlers in core/plugins/handlers/plugins.ts. P9 removes the shadowed switch cases.
import type { ApiArea } from "./define";

export const PLUGINS_API = {} as const satisfies ApiArea;
