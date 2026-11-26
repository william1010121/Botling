/// <reference types="node" />
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { inlineTokens } from "../../../Web/kit/build.mjs";
import { readStylesCss, stylesCssPath } from "./helpers/styles-css";

// desktop/src/renderer/styles.css imports Web/src/tokens.css followed by the section files in desktop/src/renderer/styles/NN-*.css.
// Semantic checks: every section file is imported once in sorted order, readStylesCss() and inlineTokens() resolve all imports,
// and the real renderer build includes both the shell sections and ModelPicker.css.
const sectionsDir = join(__dirname, "../../src/renderer/styles");
const modelPickerPath = join(__dirname, "../../src/renderer/ModelPicker.css");
const sections = () => readdirSync(sectionsDir).filter((name) => name.endsWith(".css")).sort();

describe("styles.css cut into sections", () => {
  it("keeps only imports in styles.css, starting with tokens.css and listing every section file in sorted order", () => {
    const lines = readFileSync(stylesCssPath, "utf8").trimEnd().split("\n");
    expect(lines[0]).toMatch(/^@import "[./]*Web\/src\/tokens\.css";$/);
    expect(lines.every((line) => /^@import "[\w./-]+\.css";$/.test(line))).toBe(true);
    const names = sections();
    expect(names.length).toBeGreaterThanOrEqual(4);
    expect(lines.slice(1)).toEqual(names.map((name) => `@import "./styles/${name}";`));
  });

  it("reads back, for the tests, with all section imports resolved and core shell rules present", () => {
    const css = readStylesCss();
    expect(css).not.toContain('@import "./styles/');
    for (const marker of [".shell { height: 100%", ".new-bot {", ".plugin-slot-frame {", ".bp-top {", ".theme-thumb-dark", ".panel-unavailable", ".plugins-panel"]) {
      expect(css, marker).toContain(marker);
    }
  });

  it("inlines tokens.css and every section with no unresolved @import remaining", () => {
    const inlined = inlineTokens(readFileSync(stylesCssPath, "utf8"), stylesCssPath);
    expect(inlined).not.toMatch(/@import\s+"/);
    expect(inlined).toContain(":root");
    expect(inlined).toContain("--ground");
    expect(inlined).toContain(".shell { height: 100%");
    expect(inlined).toContain(".theme-thumb-dark");
  });

  it("emits a real renderer styles.css containing the inlined shell sections and ModelPicker.css", async () => {
    const { buildRenderer } = await import(join(__dirname, "../../build-renderer.mjs"));
    const outdir = mkdtempSync(join(tmpdir(), "botling-styles-split-"));
    try {
      await buildRenderer({ outdir });
      const built = readFileSync(join(outdir, "styles.css"), "utf8");
      const modelPicker = readFileSync(modelPickerPath, "utf8").trim();
      expect(built).not.toMatch(/@import\s+"/);
      expect(built).toContain(".shell { height: 100%");
      expect(built).toContain(".theme-thumb-dark");
      expect(built).toContain(modelPicker);
    } finally {
      rmSync(outdir, { recursive: true, force: true });
    }
  }, 60_000);
});
