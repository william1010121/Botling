// The status strip above the input box fills the chat like the transcript does (frame.css); a fixed width in the
// board plugin's stylesheet (loaded after frame.css) would pin it narrow and off-centre in a wide chat.
import { expect, it } from "vitest";
import { readFileSync } from "node:fs";

/** One CSS rule as written: its selectors, its declarations by property (a later one wins) and the at-rule it sits in (`""` at top level). */
interface CssRule { selectors: string[]; decls: Map<string, string>; media: string }

/** Split `text` at `separator`, except inside parentheses or quotes. */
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

/** The style rules of a stylesheet in source order (comments dropped; `@media`/`@container`/`@supports` bodies flattened, their prelude in `media`). */
function parseCss(source: string, media = ""): CssRule[] {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/@(?:import|charset|namespace)\b[^;{}]*;/g, "");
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
    if (prelude.startsWith("@")) { if (/^@(media|container|supports|layer)\b/.test(prelude)) rules.push(...parseCss(body, prelude)); }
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

const boardCss = () => parseCss(readFileSync("builtin-plugins/botling.board/src/board.css", "utf8"));

it("the pin strip takes the chat's full width, not a fixed one", () => {
  const strip = boardCss().filter((rule) => rule.media === "" && rule.selectors.includes("#pin-area"));
  expect(strip.length).toBeGreaterThan(0);
  expect(strip.map((rule) => rule.decls.get("max-width")).filter((value) => value !== undefined)).toEqual(["none"]);
});

it("in a narrow chat a chip with a value drops its icon, keeps its dot; wide chats keep the icon", () => {
  const rules = boardCss();
  const narrow = rules.filter((rule) => /^@container status-strip \(max-width: \d+px\)$/.test(rule.media));
  expect(narrow.length).toBeGreaterThan(0);
  const width = Number(/max-width: (\d+)px/.exec(narrow[0]!.media)![1]);
  // The docked chat beside the Note is about 330px; the main chat is far wider.
  expect(width).toBeGreaterThanOrEqual(400);
  expect(width).toBeLessThanOrEqual(560);
  const chip = ".pin-chip:has(.pin-chip-status)";
  const inQuery = (selector: string) => narrow.filter((rule) => rule.selectors.includes(selector));
  expect(inQuery(`${chip} .pin-chip-icon > :not(.pin-chip-dot)`).map((rule) => rule.decls.get("display"))).toEqual(["none"]);
  expect(inQuery(`${chip} .pin-chip-dot`).map((rule) => rule.decls.get("position"))).toEqual(["static"]);
  // Only chips with a value lose the icon (a value-less chip would be empty).
  for (const rule of narrow) for (const selector of rule.selectors) expect(selector.startsWith(chip), selector).toBe(true);
  // Outside the query the icon is still drawn as before.
  const wide = rules.filter((rule) => rule.media === "" && rule.selectors.includes(".pin-chip-icon"));
  expect(wide.map((rule) => [rule.decls.get("position"), rule.decls.get("flex"), rule.decls.get("width")])).toContainEqual(["relative", "none", "16px"]);
});
