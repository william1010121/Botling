// Remote v1 (docs/remote-v1.md): `chat.older`, the lines before one of a bot's chat, a page at a time, back to its start,
// through botlingd's own `chat.history`. The same lines the computer shows, for a bot in the device's scope only, and for
// reading only: nothing of an older line can be answered. The device and its scope are checked again after the reads.
// `lineBefore` finds one older line for `render.get` and `file.read`, which name the line after it.
import type { MessageView } from "../contract";
import type { CallResult, DaemonPort } from "./gateway";
import { remoteLine } from "./lines";
import { fitsOneFrame, type RemoteOlder } from "./wire";

/** What `chat.older` needs of the gateway: botlingd, and a check of the device for this bot (asked before and after). */
export interface OlderHost {
  daemon: Pick<DaemonPort, "older">;
  /** Null: this device may not see that bot. The answer asks the device record again, against the bot as read. */
  sees(botId: string): Promise<(() => "ok" | "revoked" | "gone") | null>;
}

/** Pages of nothing but dividers passed over in one call, at most. */
const EMPTY_PAGES = 5;

const fail = (code: "not_found" | "revoked", message: string): CallResult => ({ ok: false, error: { code, message } });

export async function chatOlder(host: OlderHost, botId: string, before: string, limit: number): Promise<CallResult> {
  const still = await host.sees(botId);
  if (!still) return fail("not_found", "No such bot on this host.");
  let cursor = before;
  let lines: MessageView[] = [];
  let more = false;
  for (let page = 0; page < EMPTY_PAGES; page++) {
    const read = await host.daemon.older(botId, cursor);
    if (!read) return fail("not_found", "That line is no longer in the chat.");
    lines = read.messages.filter((message) => message.role !== "divider");
    more = read.more && read.messages.length > 0;
    if (lines.length || !more) break;
    cursor = read.messages[0]!.id;
  }
  const now = still();
  if (now === "revoked") return fail("revoked", "This device is no longer paired with this host.");
  if (now === "gone") return fail("not_found", "No such bot on this host.");
  const view: RemoteOlder = { botId, before, lines: lines.slice(-limit).map(readOnly), more: more || lines.length > limit };
  while (view.lines.length > 1 && !fitsOneFrame(view)) {
    view.lines.shift();
    view.more = true;
  }
  return { ok: true, result: view };
}

/** An older line is for reading: what it asked is answered where the newest lines are read, or on the computer. */
function readOnly(message: MessageView) {
  const line = remoteLine(message);
  if (line.answerable) {
    line.answerable = false;
    line.elsewhere = true;
  }
  return line;
}

/** The line `messageId` among those just before line `before`, or undefined. */
export async function lineBefore(daemon: Pick<DaemonPort, "older">, botId: string, messageId: string, before: string | undefined): Promise<MessageView | undefined> {
  if (before === undefined) return undefined;
  return (await daemon.older(botId, before))?.messages.find((message) => message.id === messageId);
}
