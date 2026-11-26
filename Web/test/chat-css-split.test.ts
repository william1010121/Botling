/// <reference types="node" />
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { inlineTokens } from "../kit/build.mjs";
import { chatCssPath, readChatCss } from "./helpers/chat-css";

// Web/src/chat.css imports ./tokens.css followed by every section file under Web/src/chat/NN-*.css.
// Semantic checks: every section file is imported once in sorted order, readChatCss() resolves all section imports,
// and inlineTokens() resolves tokens.css and all sections for the built chat page.
describe("chat.css cut into sections", () => {
  it("keeps only imports in chat.css, starting with tokens.css and listing every section file in sorted order", () => {
    const lines = readFileSync(chatCssPath, "utf8").trimEnd().split("\n");
    expect(lines[0]).toBe('@import "./tokens.css";');
    expect(lines.every((line) => /^@import "\.\/[\w./-]+\.css";$/.test(line))).toBe(true);
    const sections = readdirSync(join(__dirname, "../src/chat")).filter((name) => name.endsWith(".css")).sort();
    expect(sections.length).toBeGreaterThanOrEqual(3);
    expect(lines.slice(1)).toEqual(sections.map((name) => `@import "./chat/${name}";`));
  });

  it("reads back, for the tests, with all chat section imports resolved and key rules from each section present", () => {
    const css = readChatCss();
    expect(css.startsWith('@import "./tokens.css";')).toBe(true);
    expect(css).not.toContain('@import "./chat/');
    for (const marker of ["--chat-avatar-size", ".folded-choice", ".refresh-interval", ".report-card", ".message-footer", ".md-task", "body.chat-board"]) {
      expect(css, marker).toContain(marker);
    }
  });

  it("inlines tokens.css and every section with no unresolved @import remaining", () => {
    const built = inlineTokens(readFileSync(chatCssPath, "utf8"), chatCssPath);
    expect(built).not.toMatch(/@import\s+"/);
    expect(built).toContain("--ground");
    expect(built).toContain("--chat-avatar-size");
    expect(built).toContain(".report-card");
  });
});
