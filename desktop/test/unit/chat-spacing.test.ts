// The chat's spacing (user report 2026-11-21: "平鋪的時候他跟左右要有 margin … 很多地方 margin 都會有一點卡"): one shared set of tokens
// (`--chat-gutter` outside, `--chat-inset` inside, `--chat-overlay-inset` for hover bars) instead of 24 / 18 / 14 / 8 / 6 / -4 / -6 typed
// on each rule; in the Flat style a figure has a frame (the bubble is gone and the component's contract says the bubble is its frame);
// the three rows of the input box share one inset; the hover bars sit on one token. Nothing is opened: the stylesheets are read as text
// (as rail-foot-overlay-layout.test.ts does), so no window is made and no focus is taken.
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

describe("Flat style: a figure has a frame, inset from the page's edge", () => {
  it("`.figure` gets the app's own frame (bubble colour, the composer's border and a radius) and an inset by --chat-inset", () => {
    expect(need("body.chat-flat .figure", "background")).toBe("var(--bubble)");
    expect(need("body.chat-flat .figure", "border")).toMatch(/^1px solid var\(--border\)$/);
    expect(need("body.chat-flat .figure", "border-radius")).toBe("12px");
    expect(sides(need("body.chat-flat .figure", "padding")).left).toBe("var(--chat-inset)");
    expect(sides(need("body.chat-flat .figure", "padding")).right).toBe("var(--chat-inset)");
  });

  it("the frame is drawn only in Flat: a bubble already is the frame in the other style", () => {
    expect(value(".figure", "background")).toBeUndefined();
    expect(value(".figure", "border")).toBeUndefined();
  });

  it("the user's line in Flat starts at the page's text edge and carries its inset in the tile (text and tile share --chat-inset)", () => {
    expect(sides(need("body.chat-flat .user-bubble", "padding")).left).toBe("var(--chat-inset)");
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

  it("the reply's toolbar, the card's toolbar and the pin bar: top and right", () => {
    onToken(".row.wide > .message-actions", ["top", "right"]);
    onToken(".row.wide > .reply-button", ["top", "right"]);
    onToken(".worker-card-tools", ["top", "right"]);
    onToken(".pin-bar", ["top", "right"]);
    onToken(".preview-bar", ["top", "right"]);
    onToken(".pin-holder.wide-part > .pin-bar", ["top", "right"]);
  });

  it("the reactions and the read marks keep to the token on the right edge", () => {
    onToken(".message-footer > .reactions:not(.has-reactions)", ["right"]);
    onToken(".row:not(.latest) .message-footer > .seen-marks", ["right"]);
  });

  it("a toolbar made room for by `data-actions` is moved by the token plus the buttons' width, for the preview bar, the pin bar and the card's toolbar", () => {
    for (const n of [1, 2, 3, 4, 5]) {
      const shift = (selector: string) => need(`.row.wide[data-actions="${n}"] ${selector}`, "right");
      for (const selector of [".preview-holder.wide-part > .preview-bar", ".bubble.wide > .pin-holder.wide-part:first-child > .pin-bar", ".worker-card > .worker-card-tools"]) {
        expect(shift(selector), `data-actions=${n} ${selector}`).toMatch(/^calc\(var\(--chat-overlay-inset\) \+ \d+px\)$/);
      }
    }
  });
});

describe("the pin bar of a card's figure is not drawn over the section titles", () => {
  it("no rule puts a pin bar at the top-left of a figure in a worker card (the old rule: board.css `left: 8px; right: auto`)", () => {
    for (const rule of rules) {
      if (!rule.selectors.some((s) => s.includes(".worker-card") && s.includes(".pin-bar") && !s.includes(".worker-card-tools"))) continue;
      expect(rule.decl.left, rule.selectors.join(", ")).toBeUndefined();
    }
  });

  it("in a card's toolbar the bar is part of the toolbar's row (not absolutely placed)", () => {
    expect(need(".worker-card-tools .pin-bar", "position")).toBe("static");
  });
});

describe("the figure grid and a card's pin bars: the rules their layout rests on", () => {
  it("a grid cell may shrink below its content and has no margin of its own (the grid's gap is the only space)", () => {
    expect(need(".figure-grid > *", "min-width")).toBe("0");
    expect(need(".figure-grid > *", "margin-top")).toBe("0");
  });

  it("a figure in the grid has no side margin in a wide reply, and a grid in a worker card has no top margin", () => {
    expect(need(".bubble.wide > .wide-part", "margin-left")).toBe("0");
    expect(need(".bubble.wide > .figure-grid > .wide-part", "margin-left")).toBe("0");
    expect(need(".bubble.wide > .figure-grid > .wide-part", "margin-right")).toBe("0");
    expect(need(".worker-card-body > .figure-grid", "margin-top")).toBe("0");
  });

  it("in a card's toolbar only the bar of the figure last pointed at (`.current`) is drawn", () => {
    expect(need(".worker-card-tools .pin-bar", "display")).toBe("none");
    expect(need(".worker-card-tools .pin-bar.current", "display")).toBe("flex");
  });

  it("each button of the reply's toolbar moves a card's bar and a card's toolbar by one button (30px) further, from the first count to the fifth", () => {
    const px = (text: string) => Number(/\+ (\d+)px\)$/.exec(text)![1]);
    for (const selector of [".bubble.wide > .pin-holder.wide-part:first-child > .pin-bar", ".worker-card > .worker-card-tools"]) {
      const shifts = [1, 2, 3, 4, 5].map((n) => px(need(`.row.wide[data-actions="${n}"] ${selector}`, "right")));
      expect(shifts.slice(1).map((shift, i) => shift - shifts[i]!), selector).toEqual([30, 30, 30, 30]);
    }
  });
});
