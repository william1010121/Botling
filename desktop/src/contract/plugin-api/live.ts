// The `live` area of the plugin host API's method table (see ../plugin-api-table.ts): live sources (core/live-sources).
// "exec": a source can be a file on another host, read with ssh (only a host the user allowed in the bot's folder).
import type { ApiAccess, ApiArea } from "./define";

export const LIVE_ACCESS = {
  permission: "exec",
  what: "Watching live sources",
} satisfies ApiAccess;

export const LIVE_API = {
  "live.watch": LIVE_ACCESS,
  "live.unwatch": LIVE_ACCESS,
} satisfies ApiArea;
