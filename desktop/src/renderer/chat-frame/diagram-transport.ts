import { isChatDiagram, isChatDiagramId, isDiagramSource, type ChatDiagram } from "../../contract/chat-diagram";
import type { EditorStamp } from "../../editor-host-wire";
import type { FrameMessage, ShellMessage } from "./protocol";

type DiagramReply = Extract<ShellMessage, { botling: "chatDiagram" }>;

export async function forwardChatDiagram(
  { id, source }: { id?: unknown; source?: unknown },
  currentDocument: () => EditorStamp | null | undefined,
  send: (reply: DiagramReply) => void,
  render: ((source: string) => Promise<unknown>) | undefined,
): Promise<void> {
  if (!isChatDiagramId(id) || !isDiagramSource(source)) return;
  const start = currentDocument();
  let value: unknown = null;
  try { value = await render?.(source); } catch { /* the caller receives the existing fallback */ }
  const current = currentDocument();
  if (start?.documentGeneration !== current?.documentGeneration || start?.surfaceId !== current?.surfaceId) return;
  send({ botling: "chatDiagram", id, value: isChatDiagram(value) ? value : null });
}

export function createChatDiagramTransport(
  send: (message: FrameMessage) => boolean,
  subscribe: (receive: (message: ShellMessage) => void) => void,
  onDisconnect: (disconnected: () => void) => void,
): (source: string) => Promise<ChatDiagram | null> {
  const pending = new Map<string, (result: ChatDiagram | null) => void>();
  subscribe(message => {
    if (message?.botling === "chatDiagram") pending.get(message.id)?.(isChatDiagram(message.value) ? message.value : null);
  });
  onDisconnect(() => { for (const finish of pending.values()) finish(null); });
  return source => new Promise(resolve => {
    const id = crypto.randomUUID();
    const finish = (result: ChatDiagram | null) => {
      clearTimeout(timer);
      pending.delete(id);
      resolve(result);
    };
    const timer = setTimeout(() => finish(null), 6_000);
    pending.set(id, finish);
    if (!send({ botling: "action", action: { type: "renderChatDiagram", id, source } })) finish(null);
  });
}
