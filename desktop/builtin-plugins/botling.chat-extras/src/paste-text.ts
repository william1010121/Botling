// What a long paste is and how it travels in a message. No DOM and no imports: the chat plugin (paste.ts) and the
// phone page (web-remote) both use these, so a paste sent from either one shows as a chip on the other.

/** A paste over either limit becomes a chip instead of text in the box; 0 turns that limit off. */
export const PASTE_CHARS = 1000;
export const PASTE_LINES = 15;

export interface PasteLimits { chars: number; lines: number }

/** Lines as an editor counts them: a final line break does not start another. */
export function countLines(text: string): number {
  if (text === "") return 0;
  return text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n").length;
}

export function shouldCollapse(text: string, limits: PasteLimits): boolean {
  return (limits.chars > 0 && text.length > limits.chars) || (limits.lines > 0 && countLines(text) > limits.lines);
}

const OPEN = "<pasted-text>\n";
const CLOSE = "\n</pasted-text>";

/** What the bot gets: your words, then the pasted text in a tag the chat page folds back into a chip. */
export function withPasted(typed: string, pasted: string | null): string {
  if (!pasted) return typed;
  return `${typed.trim() === "" ? "" : `${typed}\n\n`}${OPEN}${pasted}${CLOSE}`;
}

/** The reverse, for a sent message: the words to show and the pasted text (null: none). */
export function splitPasted(text: string): { text: string; pasted: string | null } {
  if (!text.endsWith(CLOSE)) return { text, pasted: null };
  const joined = text.lastIndexOf(`\n\n${OPEN}`);
  const start = text.startsWith(OPEN) ? 0 : joined < 0 ? -1 : joined + 2;
  if (start < 0) return { text, pasted: null };
  return { text: start === 0 ? "" : text.slice(0, start - 2), pasted: text.slice(start + OPEN.length, text.length - CLOSE.length) };
}

/** `splitPasted` for a message a host cut short: its closing tag, or part of it, is gone. */
export function splitCutPasted(text: string): { text: string; pasted: string | null } {
  const whole = splitPasted(text);
  if (whole.pasted !== null) return whole;
  const joined = text.indexOf(`\n\n${OPEN}`);
  const start = text.startsWith(OPEN) ? 0 : joined < 0 ? -1 : joined + 2;
  if (start < 0) return { text, pasted: null };
  let pasted = text.slice(start + OPEN.length);
  for (let length = CLOSE.length - 1; length > 0; length--) {
    if (pasted.endsWith(CLOSE.slice(0, length))) { pasted = pasted.slice(0, -length); break; }
  }
  return { text: start === 0 ? "" : text.slice(0, start - 2), pasted };
}
