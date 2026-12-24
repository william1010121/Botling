/**
 * Which parts of a message are formulas: one set of rules for the Mac (math.ts) and the phone page
 * (web-remote/src/markdown.ts, typed.ts). No imports, so the phone's page script takes nothing else with it.
 * `$…$` and `\(…\)` inline, `$$…$$` and `\[…\]` on their own. Single dollars follow Pandoc's rule so prices are left
 * alone: the opening `$` has a non-space right after it, the closing `$` a non-space right before it and no digit right
 * after it. A backtick between them means the second `$` is some code span's, not this formula's: a price before
 * `` `$x$` `` stays a price.
 */
export interface Formula { tex: string; display: boolean; end: number }

/** Whether the `$` at `at` may close an inline formula. */
const closes = (src: string, at: number): boolean => {
  const before = src[at - 1]!;
  return before !== "\\" && !/\s/.test(before) && !/[0-9]/.test(src[at + 1] ?? "");
};

const opens = (src: string, open: number): boolean => src[open + 1] !== undefined && !/\s/.test(src[open + 1]!);

function nextDollar(src: string, from: number): number {
  let at = src.indexOf("$", from);
  while (at !== -1 && !closes(src, at)) at = src.indexOf("$", at + 1);
  return at;
}

/** The index of the `$` that closes an inline formula opened at `open`, or -1. */
export function closingDollar(src: string, open: number): number {
  const close = opens(src, open) ? nextDollar(src, open + 2) : -1;
  return close === -1 || src.slice(open + 1, close).includes("`") ? -1 : close;
}

/**
 * The formula that starts at an index of `src`, or null. What a search found is kept, so asking at many places of a long
 * text (a row of openers that never close) reads it once, not once for each.
 */
export function formulas(src: string): (start: number) => Formula | null {
  const found = new Map<string, { from: number; at: number }>();
  const next = (closer: "$" | "`" | "$$" | "\\)" | "\\]", from: number): number => {
    const known = found.get(closer);
    if (known && from >= known.from && (known.at === -1 || from <= known.at)) return known.at;
    const at = closer === "$" ? nextDollar(src, from) : src.indexOf(closer, from);
    found.set(closer, { from, at });
    return at;
  };
  return (start) => {
    const char = src[start];
    if (char === "\\" && (src[start + 1] === "(" || src[start + 1] === "[")) {
      const display = src[start + 1] === "[";
      const close = next(display ? "\\]" : "\\)", start + 2);
      return close === -1 ? null : { tex: src.slice(start + 2, close), display, end: close + 2 };
    }
    if (char !== "$") return null;
    // $$ … $$ inside a line: shown on its own line.
    if (src[start + 1] === "$") {
      const close = next("$$", start + 2);
      if (close === -1) return null;
      const tex = src.slice(start + 2, close);
      return tex.trim() === "" ? null : { tex, display: true, end: close + 2 };
    }
    const close = opens(src, start) ? next("$", start + 2) : -1;
    const tick = close === -1 ? -1 : next("`", start + 1);
    return close === -1 || (tick !== -1 && tick < close) ? null : { tex: src.slice(start + 1, close), display: false, end: close + 1 };
  };
}
