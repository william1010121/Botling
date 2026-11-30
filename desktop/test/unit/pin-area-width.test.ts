// The status strip above the input box fills the chat like the transcript does (frame.css); a fixed width in the
// board plugin's stylesheet (loaded after frame.css) would pin it narrow and off-centre in a wide chat.
import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { parseCssRules } from "../helpers/css-rules";

const boardCss = () => parseCssRules(readFileSync("builtin-plugins/botling.board/src/board.css", "utf8"), { container: true });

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
