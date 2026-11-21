// The Plugins dialog opens from the sidebar's bottom row (`.rail-foot > .rail-plugins`), so its DOM sits inside that flex row. It must
// leave the flow (`position: fixed`), or its 940 x 680 box becomes a flex child of the row: the "New" button wraps to one character per
// line and the bot list above is squeezed to nothing (user report 2026-11-21). `.plugins-v2 { position: relative }` (written for the
// embedded Settings page) came after `.plugins-panel { position: fixed }` at the same specificity and won. No window is opened: the
// stylesheets are read as text and the cascade for the element's classes is worked out here.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const STYLES = join(__dirname, "../../src/renderer/styles");

interface Rule { classes: string[]; order: number; decl: Record<string, string> }

/** Every plain rule made of class-only compound selectors (no combinators), in file order; others cannot match a bare element. */
function rules(): Rule[] {
  const out: Rule[] = [];
  let order = 0;
  for (const file of readdirSync(STYLES).filter((name) => name.endsWith(".css")).sort()) {
    const text = readFileSync(join(STYLES, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const match of text.matchAll(/(?:^|[}])\s*([^{}@]+)\{([^{}]*)\}/g)) {
      const decl: Record<string, string> = {};
      for (const part of match[2]!.split(";")) {
        const at = part.indexOf(":");
        if (at > 0) decl[part.slice(0, at).trim()] = part.slice(at + 1).trim();
      }
      for (const selector of match[1]!.split(",").map((s) => s.trim())) {
        if (!/^(\.[\w-]+)+$/.test(selector)) continue;
        out.push({ classes: selector.slice(1).split("."), order: order++, decl });
      }
    }
  }
  return out;
}

/** The winning value of `property` for an element with exactly `classes` (specificity, then the later rule). */
function effective(classes: string[], property: string): string | undefined {
  const matching = rules().filter((rule) => property in rule.decl && rule.classes.every((name) => classes.includes(name)));
  matching.sort((a, b) => a.classes.length - b.classes.length || a.order - b.order);
  return matching.at(-1)?.decl[property];
}

describe("the sidebar's bottom row stays one row of the same height when a dialog opens from it", () => {
  it("the Plugins dialog is out of the flow (fixed), not a flex child of .rail-foot", () => {
    expect(effective(["plugins-panel", "plugins-v2"], "position")).toBe("fixed");
  });

  it("the embedded Plugins page keeps its own positioning", () => {
    expect(effective(["plugins-list", "plugins-v2"], "position")).toBe("relative");
  });

  it("the New button never wraps its label and is never squeezed", () => {
    expect(effective(["rail-new-button"], "white-space")).toBe("nowrap");
    expect(effective(["rail-new"], "flex-shrink")).toBe("0");
  });
});
