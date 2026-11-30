// Reads CSS as text for the layout tests (no window, no focus): every rule with the `@media` condition it sits in.
import { expect } from "vitest";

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

/** One CSS rule as written: its selectors (split at top-level commas), its declarations by property (a later one wins), and the at-rule it sits in (`""` at top level). */
export interface CssRule { selectors: string[]; decls: Map<string, string>; media: string }

/** Split `text` at `separator`, except inside parentheses or quotes (`:is(a, b)` stays one selector; `url(data:…;base64,…)` one value). */
function splitTop(text: string, separator: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = "";
  let part = "";
  for (const char of text) {
    if (quote) { if (char === quote) quote = ""; }
    else if (char === '"' || char === "'") quote = char;
    else if (char === "(") depth++;
    else if (char === ")") depth--;
    if (char === separator && depth === 0 && !quote) { out.push(part); part = ""; } else part += char;
  }
  out.push(part);
  return out.map((piece) => piece.replace(/\s+/g, " ").trim()).filter(Boolean);
}

/**
 * The style rules of a stylesheet in source order (comments and `@import`/`@charset` lines dropped; `@media`/`@supports`/`@layer`
 * bodies flattened with their prelude in `media`). `@container` bodies are flattened too only when `container` is set.
 */
export function parseCssRules(source: string, options: { container?: boolean } = {}, media = ""): CssRule[] {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/@(?:import|charset|namespace)\b[^;{}]*;/g, "");
  const flatten = options.container ? /^@(media|container|supports|layer)\b/ : /^@(media|supports|layer)\b/;
  const rules: CssRule[] = [];
  let at = 0;
  for (;;) {
    const open = text.indexOf("{", at);
    if (open < 0) return rules;
    let depth = 1;
    let end = open + 1;
    while (end < text.length && depth > 0) { if (text[end] === "{") depth++; else if (text[end] === "}") depth--; end++; }
    const prelude = text.slice(at, open).replace(/\s+/g, " ").trim();
    const body = text.slice(open + 1, end - 1);
    if (prelude.startsWith("@")) { if (flatten.test(prelude)) rules.push(...parseCssRules(body, options, prelude)); }
    else {
      const decls = new Map<string, string>();
      for (const declaration of splitTop(body, ";")) {
        const colon = declaration.indexOf(":");
        if (colon > 0) decls.set(declaration.slice(0, colon).trim().toLowerCase(), declaration.slice(colon + 1).trim());
      }
      rules.push({ selectors: splitTop(prelude, ","), decls, media });
    }
    at = end;
  }
}

/** What the cascade gives `selector` from every rule that lists it exactly (a later rule's property wins). */
export function declarations(rules: CssRule[], selector: string): Map<string, string> {
  const found = rules.filter((rule) => rule.selectors.includes(selector));
  expect(found.length, selector).toBeGreaterThan(0);
  const merged = new Map<string, string>();
  for (const rule of found) for (const [property, value] of rule.decls) merged.set(property, value);
  return merged;
}
