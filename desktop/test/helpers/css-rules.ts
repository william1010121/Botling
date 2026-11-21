// Reads CSS as text for the layout tests (no window, no focus): every rule with the `@media` condition it sits in.
export interface Rule { media: string | null; selectors: string[]; decl: Record<string, string> }

/** Every rule of a stylesheet (comments dropped), with the `@media` condition it is in; `@keyframes` and the like are skipped. */
export function parseCss(css: string): Rule[] {
  // Comments and `@import "x";` lines (no block) go: the text after an import would otherwise be read as part of one rule's `@…` head.
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/@import[^;{}]*;/g, "");
  const out: Rule[] = [];
  const walk = (from: number, to: number, media: string | null) => {
    let at = from;
    while (at < to) {
      const open = text.indexOf("{", at);
      if (open < 0 || open >= to) return;
      let depth = 1;
      let close = open + 1;
      while (close < to && depth > 0) { const c = text[close++]; if (c === "{") depth++; else if (c === "}") depth--; }
      const head = text.slice(at, open).trim();
      const body = text.slice(open + 1, close - 1);
      if (head.startsWith("@media")) walk(open + 1, close - 1, head.slice(6).trim());
      else if (!head.startsWith("@")) {
        const decl: Record<string, string> = {};
        for (const part of body.split(";")) {
          const colon = part.indexOf(":");
          if (colon > 0) decl[part.slice(0, colon).trim()] = part.slice(colon + 1).trim();
        }
        out.push({ media, selectors: head.split(",").map((s) => s.replace(/\s+/g, " ").trim()), decl });
      }
      at = close;
    }
  };
  walk(0, text.length, null);
  return out;
}
