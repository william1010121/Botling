// Reads CSS as text for the layout tests (no window, no focus): the one parser every test that reads a stylesheet uses.
import { expect } from "vitest";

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
