import { t } from "./i18n";

/**
 * A long bot reply is read in the chat itself (2026-11-21: long results are written in the reply, not in a .md file).
 * When its text is long, the reply is drawn inside `.long-reply`, folded to a height with an expand control; the words
 * stay whole in the page (folding is CSS only), so Find, selection and copy see all of it. Kept apart from the message
 * body so a redesign of the chat restyles it alone.
 */
export const LONG_REPLY_CHARS = 1_600;
export const LONG_REPLY_LINES = 28;

/** Piece keys (message id/piece number) whose long reply the user opened; a redraw of the same message keeps the choice. */
const opened = new Set<string>();

export function isLongReply(text: string): boolean {
  return text.length > LONG_REPLY_CHARS || text.split("\n").length > LONG_REPLY_LINES;
}

/** The reply's markdown element inside a fold with its control when `text` (that piece of the message) is long; else the element itself. */
export function longReply(content: HTMLElement, messageId: string, text: string): HTMLElement {
  if (!isLongReply(text)) return content;
  const wrap = document.createElement("div");
  wrap.className = "long-reply";
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "long-reply-toggle";
  const show = (open: boolean) => {
    wrap.classList.toggle("collapsed", !open);
    toggle.setAttribute("aria-expanded", String(open));
    toggle.textContent = t(open ? "longReply.collapse" : "longReply.expand");
  };
  show(opened.has(messageId));
  toggle.addEventListener("click", () => {
    const open = wrap.classList.contains("collapsed");
    if (open) opened.add(messageId); else opened.delete(messageId);
    show(open);
  });
  wrap.append(content);
  const box = document.createElement("div");
  box.className = "long-reply-box";
  box.append(wrap, toggle);
  // A fold that hides nothing (the text turned out short once drawn) is taken away; not measured while out of the page.
  requestAnimationFrame(() => {
    if (wrap.isConnected && wrap.clientHeight > 0 && wrap.classList.contains("collapsed") && wrap.scrollHeight <= wrap.clientHeight + 4) { wrap.classList.remove("collapsed"); toggle.hidden = true; }
  });
  return box;
}
