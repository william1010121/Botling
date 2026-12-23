// Remote v1 (docs/remote-v1.md): `chat.markRead`, the page saying a chat's newest line has been seen. botlingd's
// `chat.read` (not this protocol's op of that name) takes the bot's unread count to 0, on the computer too. Only for a
// bot in the device's scope. `through` is the newest line the page showed: botlingd's mark clears everything, so with a
// newer line in the chat nothing is marked (the page asks again once it shows that line). The device is checked again
// after the reads: one revoked meanwhile marks nothing.
import type { CallResult, DaemonPort } from "./gateway";

/** What it needs of the gateway: botlingd, whether the device sees a bot now, whether it is still paired. */
export interface MarkReadHost {
  daemon: Pick<DaemonPort, "lines" | "markRead">;
  sees(botId: string): Promise<boolean>;
  paired(): boolean;
}

export async function markRead(host: MarkReadHost, botId: string, through: string): Promise<CallResult> {
  if (!(await host.sees(botId))) return { ok: false, error: { code: "not_found", message: "No such bot on this host." } };
  const newest = (await host.daemon.lines(botId)).findLast((line) => line.role !== "divider")?.id;
  if (!host.paired()) return { ok: false, error: { code: "revoked", message: "This device is no longer paired with this host." } };
  if (newest !== through) return { ok: false, error: { code: "changed", message: "This chat has newer lines." } };
  await host.daemon.markRead(botId);
  return { ok: true, result: { botId } };
}
