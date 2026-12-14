// Outside text as one clean line (L-004), shared by the peer dispatcher and its handlers (its own file so a handler
// module can use it without importing the dispatcher that imports the handler).

/** The most characters `peerCleanLine` keeps (`peer.worker.approve.reason`'s own cap). */
const CLEAN_LINE_MAX = 2_000;

/**
 * Outside text as one clean line (L-004): every control character (line breaks, ESC, NUL, …) and U+2028 / U+2029 is
 * written as its `\uXXXX` escape, and the result is cut to `max` characters (ending in "…").
 */
export function peerCleanLine(text: string, max = CLEAN_LINE_MAX): string {
  const escaped = text.replace(/[\p{Cc}\u2028\u2029]/gu, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const chars = Array.from(escaped);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : escaped;
}
