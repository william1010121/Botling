// @vitest-environment jsdom
// A card above what you read changes height: Chromium's scroll anchoring may already have scrolled for it,
// WebKit has none. keepReading scrolls only what is still left, so exactly one of them acts.
import { expect, it } from "vitest";
import { keepReading } from "../../../Web/src/component-frames";

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

/** A card from y=-400 that was 100 tall (the view starts at 0), and where its bottom is after growing. */
function grown(bottomNow: number, edge: "top" | "bottom" = "bottom") {
  document.body.innerHTML = `<div id="scroller"><div id="card"></div></div>`;
  const scroller = document.getElementById("scroller")!;
  const card = document.getElementById("card")!;
  let top = 1200;
  Object.defineProperty(scroller, "scrollTop", { get: () => top, set: (value: number) => { top = value; } });
  scroller.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
  card.getBoundingClientRect = () => ({ bottom: bottomNow }) as DOMRect;
  keepReading(card, { top: -400, bottom: -300, height: 100 } as DOMRect, 400, edge);
  return scroller.scrollTop;
}

it("scrolls by what the card grew when the browser did not (no scroll anchoring)", () => {
  expect(grown(0)).toBe(1500);
});

it("scrolls no further when the browser already kept the reading place", () => {
  expect(grown(-300)).toBe(1200);
  expect(grown(-300, "top")).toBe(1200);
});
