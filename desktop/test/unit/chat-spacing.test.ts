// The chat's spacing (user report 2026-11-21: "平鋪的時候他跟左右要有 margin … 很多地方 margin 都會有一點卡"): one shared set of tokens
// (`--chat-gutter` outside, `--chat-inset` inside, `--chat-overlay-inset` for hover bars) instead of 24 / 18 / 14 / 8 / 6 / -4 / -6 typed
// on each rule; a figure has no frame of its own (the note is its frame);
// the three rows of the input box share one inset; the hover bars sit on one token. Nothing is opened: the stylesheets are parsed from text
// (parseCss; the CSS files are this test's input, there is no built copy to read instead), so no window is made and no focus is taken.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readChatCss } from "../../../Web/test/helpers/chat-css";
import { parseCss } from "../helpers/css-rules";

const frameCss = readFileSync(join(__dirname, "../../src/renderer/chat-frame/frame.css"), "utf8");
const boardCss = readFileSync(join(__dirname, "../../builtin-plugins/botling.board/src/board.css"), "utf8");
const page = `${readChatCss()}\n${frameCss}\n${boardCss}`;

const rules = parseCss(page);

/** The last value `property` gets from a rule whose selector list has `selector` (outside any `@media` unless `media` is given). */
function value(selector: string, property: string, media: string | null = null): string | undefined {
  return rules.filter((rule) => rule.media === media && rule.selectors.includes(selector) && property in rule.decl).at(-1)?.decl[property];
}
const need = (selector: string, property: string, media: string | null = null): string => {
  const got = value(selector, property, media);
  expect(got, `${selector} { ${property} } (${media ?? "no media"})`).toBeDefined();
  return got!;
};
/** The left and right padding of a `padding` shorthand (1 to 4 values), as written. */
function sides(padding: string): { left: string; right: string } {
  const parts = padding.split(/\s+(?![^(]*\))/);
  const right = parts[1] ?? parts[0]!;
  return { right, left: parts[3] ?? right };
}

describe("the spacing tokens", () => {
  it("the chat defines the three tokens once, and a phone narrows only the gutter", () => {
    expect(need(":root", "--chat-gutter")).toBe("24px");
    expect(need(":root", "--chat-inset")).toBe("16px");
    expect(need(":root", "--chat-overlay-inset")).toBe("6px");
    expect(need(":root", "--chat-gutter", "(width < 480px)")).toBe("16px");
  });

  it("the transcript, the input box and the pinned row take their outer edge from --chat-gutter (no 24px or 16px typed on the sides)", () => {
    for (const [selector, property] of [["#messages", "padding"], ["#composer-slot", "padding"], ["#pin-area", "padding"]] as const) {
      const { left, right } = sides(need(selector, property));
      expect(left, `${selector} { ${property} } left`).toBe("var(--chat-gutter)");
      expect(right, `${selector} { ${property} } right`).toBe("var(--chat-gutter)");
    }
    expect(need(".composer-bar", "right")).toBe("var(--chat-gutter)");
    // The phone's own 16px rules are gone: the token does it.
    expect(value("#messages", "padding-left", "(width < 480px)")).toBeUndefined();
    expect(value("#composer-slot", "padding-left", "(width < 480px)")).toBeUndefined();
    expect(value(".composer-bar", "right", "(width < 480px)")).toBeUndefined();
  });

  it("a bubble and the user's tile are padded by --chat-inset", () => {
    expect(sides(need(".bubble", "padding")).left).toBe("var(--chat-inset)");
    expect(sides(need(".user-bubble", "padding")).left).toBe("var(--chat-inset)");
  });
});

describe("a figure has no frame of its own: the note is its frame", () => {
  it("`.figure` draws no background or border (the Flat style's frame is gone; the bubble, or the note's column, is the frame)", () => {
    expect(value(".figure", "background")).toBeUndefined();
    expect(value(".figure", "border")).toBeUndefined();
    expect(rules.filter((rule) => rule.selectors.some((selector) => selector.includes("chat-flat"))), "no rule of the removed Flat style").toEqual([]);
  });

  it("a note is padded by --chat-inset like the bubble it replaces (the column that is the note, and the user's tile)", () => {
    // parseCss splits a selector list at every comma, including the ones inside :is(): match the rule by its first and last piece (the column itself, not its `> .bubble` or `.bot-bubble` siblings).
    const note = rules.filter((rule) => rule.media === null && rule.selectors[0]?.startsWith("body.chat-board #messages .row.note > :is(.speaker-column") === true
      && rule.selectors.at(-1) === ".reaction-message-column)");
    expect(note.length, "the note's column rule").toBeGreaterThan(0);
    expect(note.at(-1)!.decl.padding).toBe("12px var(--chat-inset)");
    expect(sides(need(".user-bubble", "padding")).left).toBe("var(--chat-inset)");
  });
});

describe("the input box's rows share one inset", () => {
  const rows = [".reply-bar", ".pending-files", ".composer-row", ".composer-chips"];
  it("each text row is padded by --chat-inset on both sides", () => {
    for (const row of rows) {
      const { left, right } = sides(need(row, "padding"));
      expect(left, row).toBe("var(--chat-inset)");
      expect(right, row).toBe("var(--chat-inset)");
    }
  });

  it("the tools row (+, engine) holds 32px boxes whose 16px icons then start at the same inset: half of it", () => {
    const { left, right } = sides(need(".composer-tools", "padding"));
    expect(left).toBe("calc(var(--chat-inset) / 2)");
    expect(right).toBe("calc(var(--chat-inset) / 2)");
  });
});

describe("hover bars sit on --chat-overlay-inset", () => {
  const onToken = (selector: string, properties: string[], sign: "" | "-" = "") => {
    for (const property of properties) {
      const got = need(selector, property);
      expect(got, `${selector} { ${property} }`).toContain("var(--chat-overlay-inset)");
      if (sign === "") expect(got).not.toMatch(/(^|[^\w-])-?\d+px\s*$/);
    }
  };

  it("the reply's toolbar, the preview bar and the pin bar: top and right", () => {
    onToken(".row.wide > .message-actions", ["top", "right"]);
    onToken(".row.wide > .reply-button", ["top", "right"]);
    onToken(".pin-bar", ["top", "right"]);
    onToken(".preview-bar", ["top", "right"]);
    onToken(".pin-holder.wide-part > .pin-bar", ["top", "right"]);
  });

  it("the reactions and the read marks keep to the token on the right edge", () => {
    onToken(".message-footer > .reactions:not(.has-reactions)", ["right"]);
    onToken(".row:not(.latest) .message-footer > .seen-marks", ["right"]);
  });

  it("a toolbar made room for by `data-actions` is moved by the token plus the buttons' width, for the preview bar and the pin bar", () => {
    for (const n of [1, 2, 3, 4, 5]) {
      const shift = (selector: string) => need(`.row.wide[data-actions="${n}"] ${selector}`, "right");
      for (const selector of [".preview-holder.wide-part > .preview-bar", ".bubble.wide > .pin-holder.wide-part:first-child > .pin-bar"]) {
        expect(shift(selector), `data-actions=${n} ${selector}`).toMatch(/^calc\(var\(--chat-overlay-inset\) \+ \d+px\)$/);
      }
    }
  });
});

describe("the figure grid, markdown cards, and pin bars: the rules their layout rests on", () => {
  it("a grid cell may shrink below its content and has no margin of its own (the grid's gap is the only space)", () => {
    expect(need(".figure-grid > *", "min-width")).toBe("0");
    expect(need(".figure-grid > *", "margin-top")).toBe("0");
  });

  it("a figure in the grid has no side margin in a wide reply, and markdown auto-cards keep their shell tokens", () => {
    expect(need(".bubble.wide > .wide-part", "margin-left")).toBe("0");
    expect(need(".bubble.wide > .figure-grid > .wide-part", "margin-left")).toBe("0");
    expect(need(".bubble.wide > .figure-grid > .wide-part", "margin-right")).toBe("0");
    expect(need(".md-card", "border-radius")).toBe("12px");
  });

  it("each button of the reply's toolbar moves a card's pin bar by one button (30px) further, from the first count to the fifth", () => {
    const px = (text: string) => Number(/\+ (\d+)px\)$/.exec(text)![1]);
    const selector = ".bubble.wide > .pin-holder.wide-part:first-child > .pin-bar";
    const shifts = [1, 2, 3, 4, 5].map((n) => px(need(`.row.wide[data-actions="${n}"] ${selector}`, "right")));
    expect(shifts.slice(1).map((shift, i) => shift - shifts[i]!), selector).toEqual([30, 30, 30, 30]);
  });
});
