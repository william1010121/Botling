// Remote v1 (docs/remote-v1.md): the charts a bot drew in its chat (html_render) for a paired device. A line names its
// charts (`RemoteLine.renders`); `render.get` gives one chart's stored HTML, and only one that a line of that bot's chat
// names, among the lines a read can show (or, with `before`, older ones: older.ts), for a bot in the device's scope. It is read through botlingd's own
// `chat.htmlRender` by that line's id (botlingd checks the sidecar's line, its offline policy and its size), so a device
// names a chart, never a file. An answer over one frame is `too_large` (the page says to look on the computer). The
// device is checked again after the reads: one revoked meanwhile gets nothing.
import type { MessageView } from "../contract";
import type { CallResult, DaemonPort } from "./gateway";
import { fitsOneFrame, MAX_READ_LINES, type RemoteRenderDoc, type RemoteRenderRef } from "./wire";

/** What `render.get` needs of the gateway: botlingd, whether the device sees a bot now, whether it is still paired. */
export interface RenderHost {
  daemon: Pick<DaemonPort, "chat" | "htmlRender" | "older">;
  sees(botId: string): Promise<boolean>;
  paired(): boolean;
}

const fail = (code: "not_found" | "too_large" | "revoked", message: string): CallResult => ({ ok: false, error: { code, message } });

/** The charts a line names, as a device gets them; undefined when it names none. */
export function remoteRenders(message: MessageView): RemoteRenderRef[] | undefined {
  const refs = message.htmlRenders;
  if (!refs?.length) return undefined;
  return refs.map((ref) => ({ id: ref.id, title: ref.title, height: ref.height ?? null }));
}

export async function renderGet(host: RenderHost, botId: string, id: string, before?: string): Promise<CallResult> {
  if (!(await host.sees(botId))) return fail("not_found", "No such bot on this host.");
  const chat = await host.daemon.chat(botId);
  // The lines a read can show (chat.read: the newest, dividers left out); a chart further back is not given.
  const shown = chat.messages.filter((message) => message.role !== "divider").slice(-MAX_READ_LINES);
  const names = (message: MessageView) => !!message.htmlRenders?.some((ref) => ref.id === id);
  let line = shown.find(names);
  if (!line && before !== undefined) {
    const older = await host.daemon.older(botId, before);
    line = older?.messages.filter((message) => message.role !== "divider").reverse().find(names);
  }
  if (!line) return fail("not_found", "That chart is not in the chat.");
  const html = await host.daemon.htmlRender(botId, line.id, id);
  // The last moment: the device may have been revoked while botlingd was read.
  if (!host.paired()) return fail("revoked", "This device is no longer paired with this host.");
  if (html === null) return fail("not_found", "That chart is not on this host any more.");
  const doc: RemoteRenderDoc | null = typeof html === "string" ? { botId, id, html } : null;
  if (!doc || !fitsOneFrame(doc)) return fail("too_large", "This chart is too large to send; open it on the computer.");
  return { ok: true, result: doc };
}
