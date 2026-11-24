/// <reference types="node" />
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { inlineTokens } from "../kit/build.mjs";
import { chatCssPath, readChatCss } from "./helpers/chat-css";

// Web/src/chat.css is cut into Web/src/chat/NN-*.css (M7-S80). The page's stylesheet must not change by accident: the
// hashes are of the stylesheet's bytes (raw, and with tokens.css put in as the app builds do), last taken for 3.2.0 (the card styles
// since card-style-1b: a failed run keeps its picture with a notice, a card's new page waits behind the old one, and the Note's
// card hand-over; then the spacing tokens, the figure grid and the Flat figure frame, card-grid-margins; then the notes board of 2026-11-22: the Flat style removed, the question row and the board in chat/07-notes-board.css, auto-fit grids, the flash on your own line; adjusted the same day: a chat style you choose, every board rule under body.chat-board, no sticky question row, no room under the newest board; then each board a `.board` container with a height cap, scrolling inside, an empty one `display: contents`; then a board's summary switch: `--messages-gap`, `.board-tab`, `.decoration-extra[hidden]`; the switch on the board's top-left edge, and on every board with a reply, 2026-11-22; then the second button of a stale summary and the footer's "Summarize N replies" hidden in the board style, 2026-11-22; the add-reaction pill floats at its own width in the board style, 2026-11-22; then no long-reply fold toggle or clip in a reply whose charts are shown, 2026-11-23; then reply prose in a board note uses the full note width without the 72ch cap, 2026-11-24). They are a snapshot: an
// edit to any chat CSS file changes them on purpose, and the same commit takes the new values from this test's failure
// message. The cut itself (only imports in chat.css, one section per import, none over 800 lines) is the third test.
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const RAW_BEFORE = "b9863530bfccf782ae43c52cf6acb71e70696c5efb7aa86e319e841f1858e977";
const BUILT_BEFORE = "756e1d0e46eba7dc5caf2bcda290c0107f3678d05b8b5b86aa2391b768261350";

describe("chat.css cut into sections", () => {
  it("builds to the snapshot bytes (tokens.css put in, as the app builds do)", () => {
    expect(sha256(inlineTokens(readFileSync(chatCssPath, "utf8"), chatCssPath))).toBe(BUILT_BEFORE);
  });

  it("reads back, for the tests, as the snapshot bytes", () => {
    expect(sha256(readChatCss())).toBe(RAW_BEFORE);
  });

  it("keeps only imports in chat.css, one section file per import, none over 800 lines", () => {
    const lines = readFileSync(chatCssPath, "utf8").trimEnd().split("\n");
    expect(lines.every((line) => /^@import "\.\/[\w./-]+\.css";$/.test(line))).toBe(true);
    const sections = readdirSync(join(__dirname, "../src/chat")).filter((name) => name.endsWith(".css")).sort();
    expect(sections.length).toBeGreaterThanOrEqual(3);
    expect(lines.slice(1)).toEqual(sections.map((name) => `@import "./chat/${name}";`));
    for (const name of sections) expect(readFileSync(join(__dirname, "../src/chat", name), "utf8").split("\n").length, name).toBeLessThan(800);
  });
});
