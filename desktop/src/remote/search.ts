// Remote v1 (docs/remote-v1.md): `chat.search`, the lines of the device's chats that say some words, found by botlingd
// (core/chat-search.ts). Only the bots the device may see are named to it, and the device and its scope are read again
// after the search. The words and what was found are never logged.
import type { BotView } from "../contract";
import type { CallResult, DaemonPort } from "./gateway";
import { fitsOneFrame, type RemoteFound, type RemoteHit } from "./wire";

export interface SearchHost {
  daemon: Pick<DaemonPort, "search">;
  /** The bots the device may see now; null: it is no longer paired. */
  bots(): Promise<BotView[] | null>;
}

export const HITS = 40;

const fail = (code: "revoked" | "unavailable", message: string): CallResult => ({ ok: false, error: { code, message } });
const revoked = () => fail("revoked", "This device is no longer paired with this host.");

/** `key`: the device, so that its next search supersedes this one. */
export async function chatSearch(host: SearchHost, query: string, key: string): Promise<CallResult> {
  const asked = await host.bots();
  if (!asked) return revoked();
  const found = await host.daemon.search(asked.map((bot) => bot.id), query, HITS, key);
  if (!found) return fail("unavailable", "This computer's Botling cannot search chats yet.");
  const now = await host.bots();
  if (!now) return revoked();
  const still = new Set(now.map((bot) => bot.id));
  const hits: RemoteHit[] = found.hits.filter((hit) => still.has(hit.botId))
    .map((hit) => ({ ...hit, role: hit.role === "user" || hit.role === "error" || hit.role === "bot" || hit.role === "relay" ? hit.role : "notice" }));
  const result: RemoteFound = { hits, more: found.more, ...(found.superseded ? { superseded: true } : {}) };
  while (result.hits.length && !fitsOneFrame(result)) {
    result.hits.pop();
    result.more = true;
  }
  return { ok: true, result };
}
