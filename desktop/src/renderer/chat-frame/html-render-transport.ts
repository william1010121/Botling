import { z } from "zod";
import { guard } from "../../contract/guard";
import { setHtmlRenderCard } from "../../../../Web/src/html-render-card";
import { TransientRead } from "../../../../Web/src/transient-read";
import { HTML_RENDER_COMPONENT, HTML_RENDER_INFO, htmlDataUrl, isChatHtmlBase64, isHtmlSplit, offlineDocument, type HtmlSplit } from "../../contract/html-render";
import { fromShell, onTransportDisconnect, toShell } from "./transport";

const isText = guard(z.string());
interface Answer { html: string; split?: HtmlSplit }

const decode = (base64: string) => Uint8Array.from(atob(base64), char => char.charCodeAt(0));

/** A whole document in one answer, checked as the card will show it. */
function acceptedHtml(html: unknown): string | null {
  if (!isChatHtmlBase64(html)) return null;
  try { return offlineDocument(decode(html)) === null ? null : html; }
  catch { return null; }
}

/**
 * A long document, one part at a time. Every part must describe the same document and the joined bytes must hash to what
 * they said, so a missing, short or changed part shows the load note and never a cut chart.
 */
async function joined(split: HtmlSplit, ask: (part: number) => Promise<Answer | null>): Promise<string | null> {
  const bytes = new Uint8Array(split.bytes);
  let length = 0;
  for (let part = 0; part < split.parts; part++) {
    const answer = await ask(part);
    const named = answer?.split;
    if (!answer || !named || named.sha256 !== split.sha256 || named.bytes !== split.bytes || !isChatHtmlBase64(answer.html)) return null;
    let piece: Uint8Array;
    try { piece = decode(answer.html); } catch { return null; }
    if (length + piece.length > split.bytes) return null;
    bytes.set(piece, length);
    length += piece.length;
  }
  if (length !== split.bytes) return null;
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), byte => byte.toString(16).padStart(2, "0")).join("");
  if (digest !== split.sha256 || offlineDocument(bytes) === null) return null;
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

export function installHtmlRenderTransport(): void {
  type Reply = { html: unknown; split?: unknown; retry?: unknown };
  const pending = new Map<string, (answer: Reply | null) => void>();
  fromShell(message => {
    if (message?.botling === "htmlRender") pending.get(message.id)?.(message);
  });
  onTransportDisconnect(() => { for (const finish of pending.values()) finish(null); });
  /**
   * One `chat.htmlRender`. A first answer that only describes a long document has no `html`. No answer (a busy or lost core)
   * throws TransientRead, so the card asks again instead of showing a failure.
   */
  const request = (botID: string, messageID: string, renderID: string, part?: number) =>
    new Promise<Reply>((resolve, reject) => {
      const id = crypto.randomUUID();
      const finish = (answer: Reply | null) => {
        clearTimeout(timer);
        pending.delete(id);
        if (!answer || answer.retry === true) reject(new TransientRead()); else resolve(answer);
      };
      const timer = setTimeout(() => finish(null), 15_000);
      pending.set(id, finish);
      if (!toShell({ botling: "action", action: { type: "readHtmlRender", id, botID, messageID, renderID, ...(part === undefined ? {} : { part }) } })) finish(null);
    });
  setHtmlRenderCard(HTML_RENDER_COMPONENT, { ...HTML_RENDER_INFO, sizes: ["4x2"], working: false, hasPrevious: false },
    async (botID, messageID, renderID) => {
      const first = await request(botID, messageID, renderID);
      if (first.split === undefined) return acceptedHtml(first.html);
      if (!isHtmlSplit(first.split)) return null;
      return joined(first.split, async part => {
        const answer = await request(botID, messageID, renderID, part);
        return isText(answer.html) && isHtmlSplit(answer.split) ? { html: answer.html, split: answer.split } : null;
      });
    },
    // A data file comes straight from disk on the chat's own origin, past the frames; a Blob goes to the card without a copy.
    async (botID, messageID, renderID, name) => {
      const passing = () => { throw new TransientRead(); };
      const response = await fetch(htmlDataUrl(botID, messageID, renderID, name)).catch(passing);
      // 503: main could not ask the core. Anything else that is not the file means there is no file to show.
      if (response.status === 503) passing();
      return response.ok ? response.blob().catch(passing) : null;
    });
}
