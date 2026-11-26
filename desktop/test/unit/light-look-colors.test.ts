import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readChatCss } from "../../../Web/test/helpers/chat-css";
import { readStylesCss } from "./helpers/styles-css";
import { darkColours, expectLightLookColours } from "./helpers/light-look-colors";

const desktop = join(__dirname, "../..");
const repo = join(desktop, "..");
const sheets = [
  "Web/src/chat.css",
  "Web/kit/src/kit.css",
  "desktop/src/renderer/styles.css",
  "desktop/src/renderer/ModelPicker.css",
  "desktop/src/renderer/chat-frame/frame.css",
  "desktop/builtin-plugins/botling.board/src/board.css",
  "desktop/builtin-plugins/botling.component-studio/studio.css",
  "desktop/builtin-plugins/botling.git/src/git.css",
  "desktop/builtin-plugins/botling.routines/src/routines.css",
  "desktop/builtin-plugins/botling.terminal/src/terminal.css",
];


describe("the light look: no dark colours written into the app's stylesheets", () => {
  it("finds a dark colour and a black shadow, and passes tokens and --shade", () => {
    expect(darkColours(".a { background: #26262C; } .b { box-shadow: 0 8px 28px rgba(0, 0, 0, 0.5); }").map((f) => f.selector)).toEqual([".a", ".b"]);
    expect(darkColours(":root { --x: #141418; } :root[data-theme=\"light\"] { --x: #E8E8ED; } .a { background: var(--x); box-shadow: 0 8px 28px rgb(0 0 0 / calc(0.5 * var(--shade))); color: #fff; }")).toEqual([]);
    expect(darkColours(":root[data-theme=\"light\"] .a { color: #1C1C1F; } .b { color: #1A1206; }").map((f) => f.selector)).toEqual([".b"]);
    // A dark rule with its own light rule is the dark look's.
    expect(darkColours(".b { color: #1A1206; } :root[data-theme=\"light\"] .b { color: #fff; }")).toEqual([]);
  });

  for (const path of sheets) {
    it(path, () => {
      const css = path === "Web/src/chat.css" ? readChatCss() : path === "desktop/src/renderer/styles.css" ? readStylesCss() : readFileSync(join(repo, path), "utf8");
      expectLightLookColours(path, css);
    });
  }
});
