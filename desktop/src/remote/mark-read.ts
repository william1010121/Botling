// Remote v1 (docs/remote-v1.md): `chat.markRead`, the page saying a chat's newest line has been seen. botlingd's
// `chat.read` (not this protocol's op of that name) takes the bot's unread count to 0, on the computer too. Only for a
// bot in the device's scope, and the device is checked again after the bots are read: one revoked meanwhile marks nothing.
import type { CallResult, DaemonPort } from "./gateway";

/** What it needs of the gateway: botlingd, whether the device sees a bot now, whether it is still paired. */
export interface MarkReadHost {
  daemon: Pick<DaemonPort, "markRead">;
  sees(botId: string): Promise<boolean>;
  paired(): boolean;
}

export async function markRead(host: MarkReadHost, botId: string): Promise<CallResult> {
  if (!(await host.sees(botId))) return { ok: false, error: { code: "not_found", message: "No such bot on this host." } };
  if (!host.paired()) return { ok: false, error: { code: "revoked", message: "This device is no longer paired with this host." } };
  await host.daemon.markRead(botId);
  return { ok: true, result: { botId } };
}
