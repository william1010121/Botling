import { CHAT_DIAGRAM_CHANNEL, isDiagramSource } from "../contract/chat-diagram";

export function chatDiagramPreload(isMainFrame: boolean, invoke: (channel: string, source: string) => Promise<unknown>) {
  if (!isMainFrame) return {};
  return {
    renderChatDiagram(source: unknown): Promise<unknown> {
      return isDiagramSource(source) ? invoke(CHAT_DIAGRAM_CHANNEL, source) : Promise.resolve(null);
    },
  };
}
