/// <reference types="node" />
// The sidebar toggle must stay clear of the macOS traffic lights (the red / yellow / green buttons the window draws over the top-left of the
// page, titleBarStyle "hiddenInset"). The lights are native: they keep their size and place when the page is zoomed (View > Zoom Out, ⌘-),
// while every CSS px of the page scales with the zoom. The toggle used to sit at a fixed `left: 78px`, so at one step of zoom out
// (x0.8333) it began at 65 points and the green light (right edge 72) covered its left edge; folded, it sat at left 14, right under the red light.
// This test reads the real stylesheet (readStylesCss), evaluates the toggle's position at several zoom factors the way the page would, and pins
// the gap to the lights in points, so no hard-coded number can pass by accident. jsdom only for the zoom watcher; no window is opened.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { followUiZoom, uiZoomFrom, UI_ZOOM_PROPERTY } from "../../src/renderer/ui-zoom";
import { readStylesCss } from "./helpers/styles-css";

/**
 * The lights' geometry in window points, measured from the owner's screenshots (CleanShot 2026-11-22, macOS 26, 2x): three 14 pt discs, red
 * at x 12, a 23 pt pitch (9 pt between discs), so the green one ends at 12 + 2 * 23 + 14 = 72; the discs span y 12 to 26.
 * main.ts sets no `trafficLightPosition`, so the platform's hiddenInset default applies (asserted below).
 */
const LIGHTS = { left: 12, diameter: 14, pitch: 23, top: 12, bottom: 26 };
const LIGHTS_RIGHT = LIGHTS.left + 2 * LIGHTS.pitch + LIGHTS.diameter;
/** Apple's own apps keep about 8 to 12 pt between the green light and the next control. */
const GAP = { min: 8, max: 12 };
/** Electron's zoomIn / zoomOut roles move the zoom level by 0.5, a level being a factor of 1.2; 0.8333 is two presses of ⌘-. */
const ZOOMS = [1.2 ** -2, 1.2 ** -1.5, 1.2 ** -1, 1.2 ** -0.5, 1, 1.2 ** 0.5, 1.2, 1.2 ** 2];
const TOGGLE = { width: 28, height: 24 };
const FOLDED_STRIP_WIDTH = 56;

const css = readStylesCss().replace(/\/\*[\s\S]*?\*\//g, "");
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({ selectors: match[1]!.split(",").map((s) => s.trim().replace(/\s+/g, " ")), body: match[2]! }));
const declarations = (body: string) => [...body.matchAll(/([\w-]+)\s*:\s*([^;]+)(?:;|$)/g)].map((m) => [m[1]!, m[2]!.trim()] as const);
/** The last declaration of `property` in a rule whose selector list names exactly `selector` (the cascade for equal specificity). */
function declared(selector: string, property: string): string {
  let found: string | undefined;
  for (const rule of rules) if (rule.selectors.includes(selector)) for (const [name, value] of declarations(rule.body)) if (name === property) found = value;
  if (found === undefined) throw new Error(`no ${property} declared for ${selector}`);
  return found;
}
const rootVars = () => {
  const vars = new Map<string, string>();
  for (const rule of rules) if (rule.selectors.includes(":root")) for (const [name, value] of declarations(rule.body)) if (name.startsWith("--")) vars.set(name, value);
  return vars;
};
/** A length of this stylesheet (px, var(), calc() with + - * /) as CSS px at the given page zoom (--ui-zoom). */
function cssPx(value: string, zoom: number): number {
  const vars = rootVars();
  vars.set(UI_ZOOM_PROPERTY, String(zoom));
  let text = value;
  for (let round = 0; round < 12 && /var\(/.test(text); round++) {
    text = text.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*))?\)/g, (_all, name: string, fallback?: string) => vars.get(name) ?? fallback ?? "NaN");
  }
  text = text.replace(/calc/g, "").replace(/(-?\d*\.?\d+)px/g, "$1");
  if (!/^[\d+\-*/().\sNa]+$/.test(text)) throw new Error(`cannot evaluate ${value} -> ${text}`);
  return Function(`"use strict"; return (${text});`)() as number;
}
const points = (value: string, zoom: number) => cssPx(value, zoom) * zoom;

describe("the sidebar toggle against the traffic lights", () => {
  it("assumes the platform's default light position: main.ts gives the window titleBarStyle hiddenInset and no trafficLightPosition", () => {
    const main = readFileSync(join(__dirname, "../../src/main/main.ts"), "utf8");
    expect(main).toMatch(/titleBarStyle:\s*process\.platform === "darwin" \? "hiddenInset"/);
    expect(main).not.toMatch(/trafficLightPosition|setWindowButtonPosition/);
    expect(readFileSync(join(__dirname, "../../src/main/browser-host.ts"), "utf8")).not.toMatch(/trafficLightPosition|setWindowButtonPosition/);
  });

  it("opened column: the toggle starts 8 to 12 points right of the green light at every page zoom", () => {
    for (const zoom of ZOOMS) {
      const start = points(declared(".rail-toggle", "left"), zoom);
      expect(start - LIGHTS_RIGHT, `zoom ${zoom.toFixed(4)}: toggle at ${start.toFixed(2)} pt, lights end at ${LIGHTS_RIGHT}`).toBeGreaterThanOrEqual(GAP.min);
      expect(start - LIGHTS_RIGHT, `zoom ${zoom.toFixed(4)}`).toBeLessThanOrEqual(GAP.max);
    }
  });

  it("opened column: the old fixed 78 px put the toggle under the green light at one step of zoom out (the owner's screenshot)", () => {
    expect(78 * 1.2 ** -1 - LIGHTS_RIGHT).toBeLessThan(0);
    expect(cssPx(declared(".rail-toggle", "left"), 1.2 ** -1) * 1.2 ** -1).toBeGreaterThan(LIGHTS_RIGHT);
  });

  it("opened column: the search field that opens beside the toggle starts after the toggle with a small gap, not under it", () => {
    for (const zoom of ZOOMS) {
      const toggleEnd = cssPx(declared(".rail-toggle", "left"), zoom) + TOGGLE.width;
      for (const selector of [".rail-top .rail-search:focus-within", ".rail-top .rail-search.has-query"]) {
        const fieldStart = cssPx(declared(selector, "left"), zoom);
        expect(fieldStart - toggleEnd, `${selector} at zoom ${zoom.toFixed(4)}`).toBeGreaterThanOrEqual(4);
        expect(fieldStart - toggleEnd, `${selector} at zoom ${zoom.toFixed(4)}`).toBeLessThanOrEqual(10);
      }
    }
  });

  it("folded strip: the toggle sits below the lights (the strip is 56 wide, the lights end at 72), 8 to 12 points under them, inside the strip", () => {
    for (const zoom of ZOOMS) {
      const top = points(declared(".rail-strip .rail-toggle", "top"), zoom);
      expect(top - LIGHTS.bottom, `zoom ${zoom.toFixed(4)}: toggle top ${top.toFixed(2)} pt, lights end at ${LIGHTS.bottom}`).toBeGreaterThanOrEqual(GAP.min);
      expect(top - LIGHTS.bottom, `zoom ${zoom.toFixed(4)}`).toBeLessThanOrEqual(GAP.max);
      const left = cssPx(declared(".rail-strip .rail-toggle", "left"), zoom);
      expect(left).toBeGreaterThanOrEqual(0);
      expect(left + TOGGLE.width).toBeLessThanOrEqual(FOLDED_STRIP_WIDTH);
    }
  });

  it("folded strip: the top area is tall enough to hold the lowered toggle, so the faces do not slide under it", () => {
    for (const zoom of ZOOMS) {
      const height = cssPx(declared(".rail-strip .rail-top", "height"), zoom);
      const toggleBottom = cssPx(declared(".rail-strip .rail-toggle", "top"), zoom) + TOGGLE.height;
      expect(height, `zoom ${zoom.toFixed(4)}`).toBeGreaterThanOrEqual(toggleBottom);
      expect(height - toggleBottom, `zoom ${zoom.toFixed(4)}`).toBeLessThanOrEqual(10);
    }
  });

  it("the opened column's top area (height 40) and the toggle's size are unchanged", () => {
    expect(declared(".rail-top", "height")).toBe("40px");
    expect(declared(".rail-toggle", "width")).toBe(`${TOGGLE.width}px`);
    expect(declared(".rail-toggle", "height")).toBe(`${TOGGLE.height}px`);
    expect(declared(".rail-toggle", "top")).toBe("8px");
  });

  it("without --ui-zoom (the Web build, or the page before it ran) the positions are those of zoom 1", () => {
    const vars = rootVars();
    expect(vars.has(UI_ZOOM_PROPERTY)).toBe(false);
    expect(cssPx(declared(".rail-toggle", "left"), 1) - LIGHTS_RIGHT).toBeGreaterThanOrEqual(GAP.min);
  });
});

describe("uiZoomFrom: the page zoom from the window's width and the page's width", () => {
  it("reads one step of zoom out: a 1120 pt window shows 1344 css px", () => {
    expect(uiZoomFrom(1120, 1344)).toBeCloseTo(1.2 ** -1, 4);
  });
  it("reads zoom in and the half steps the menu's roles make", () => {
    expect(uiZoomFrom(1120, 933)).toBeCloseTo(1.2, 3);
    expect(uiZoomFrom(1120, Math.round(1120 / 1.2 ** -0.5))).toBeCloseTo(1.2 ** -0.5, 4);
    expect(uiZoomFrom(1120, Math.round(1120 / 1.2 ** 2))).toBeCloseTo(1.44, 4);
  });
  it("is exactly 1 with no zoom, and for a width that is not a zoom step (a docked DevTools narrows the page: 1120 over 700)", () => {
    expect(uiZoomFrom(1120, 1120)).toBe(1);
    expect(uiZoomFrom(1120, 700)).toBe(1);
    expect(uiZoomFrom(1121, 1120)).toBe(1);
  });
  it("is 1 for a width that is missing, zero, negative, not finite or absurd", () => {
    for (const [outer, inner] of [[0, 0], [1120, 0], [0, 1120], [-1, 5], [Number.NaN, 5], [5, Number.NaN], [Infinity, 5], [5, Infinity], [1120, 100000]] as const) expect(uiZoomFrom(outer, inner), `${outer}/${inner}`).toBe(1);
  });
});

describe("followUiZoom: keeps --ui-zoom on the page root in step with the zoom", () => {
  const fake = (outerWidth: number, innerWidth: number) => {
    const listeners: Record<string, () => void> = {};
    const win = { outerWidth, innerWidth, addEventListener: (type: string, fn: () => void) => { listeners[type] = fn; }, removeEventListener: (type: string) => { delete listeners[type]; } };
    const props = new Map<string, string>();
    const root = { style: { setProperty: (name: string, value: string) => { props.set(name, value); } } };
    return { win, root, props, listeners };
  };
  it("sets it at once and again on every resize (a zoom step resizes the page in css px)", () => {
    const { win, root, props, listeners } = fake(1120, 1120);
    followUiZoom(win, root);
    expect(props.get(UI_ZOOM_PROPERTY)).toBe("1");
    win.innerWidth = 1344;
    listeners.resize!();
    expect(props.get(UI_ZOOM_PROPERTY)).toBe(String(Number((1.2 ** -1).toFixed(4))));
    win.innerWidth = 1120;
    listeners.resize!();
    expect(props.get(UI_ZOOM_PROPERTY)).toBe("1");
  });
  it("starts at the zoom the page already has and stops listening when told", () => {
    const { win, root, props, listeners } = fake(1000, 1200);
    const stop = followUiZoom(win, root);
    expect(Number(props.get(UI_ZOOM_PROPERTY))).toBeCloseTo(1 / 1.2, 4);
    expect(Object.keys(listeners)).toEqual(["resize"]);
    stop();
    expect(Object.keys(listeners)).toEqual([]);
  });
});
