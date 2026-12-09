import { setHtmlRenderCard } from "../../../../Web/src/html-render-card";
import { HTML_RENDER_COMPONENT, HTML_RENDER_INFO, isChatHtmlBase64, offlineDocument } from "../../contract/html-render";
import { fromShell, onTransportDisconnect, toShell } from "./transport";

function acceptedHtml(html: unknown): string | null {
  if (!isChatHtmlBase64(html)) return null;
  try {
    const bytes = Uint8Array.from(atob(html), char => char.charCodeAt(0));
    return offlineDocument(bytes) === null ? null : html;
  } catch { return null; }
}

export function installHtmlRenderTransport(): void {
  const pending = new Map<string, (html: string | null) => void>();
  fromShell(message => {
    if (message?.botling === "htmlRender") pending.get(message.id)?.(acceptedHtml(message.html));
  });
  onTransportDisconnect(() => { for (const finish of pending.values()) finish(null); });
  setHtmlRenderCard(HTML_RENDER_COMPONENT, { ...HTML_RENDER_INFO, sizes: ["4x2"], working: false, hasPrevious: false },
    (botID, messageID, renderID) => new Promise(resolve => {
      const id = crypto.randomUUID();
      const finish = (html: string | null) => {
        clearTimeout(timer);
        pending.delete(id);
        resolve(html);
      };
      const timer = setTimeout(() => finish(null), 15_000);
      pending.set(id, finish);
      if (!toShell({ botling: "action", action: { type: "readHtmlRender", id, botID, messageID, renderID } })) finish(null);
    }));
}
