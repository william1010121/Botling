/// <reference types="node" />
// The sidebar toggle must stay clear of the macOS traffic lights (the red / yellow / green buttons the window draws over the top-left of the
// page, titleBarStyle "hiddenInset"). The lights are native: they keep their size and place when the page is zoomed (View > Zoom Out, ⌘-),
// while every CSS px of the page scales with the zoom. The toggle used to sit at a fixed `left: 78px`, so at two presses of zoom out
// (x0.8333) it began at 65 points and the green light (right edge 72) covered its left edge; folded, it sat at left 14, right under the red light.
// This test reads the real stylesheet (readStylesCss), works out the cascade for the toggle in a jsdom tree (Element.matches, then specificity,
// then source order), evaluates its position at several zoom factors the way the page would, and pins the gap to the lights in points.
// The zoom itself comes from the preload (webFrame.getZoomFactor(), exposed as window.botling.zoomFactor), not from window sizes. No window is opened.
import { readFileSync } from "node:fs";
import { join } from "node:path";
// @ts-expect-error jsdom ships without .d.ts
import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { followUiZoom, TRAFFIC_LIGHTS_ATTRIBUTE, uiZoomFrom, UI_ZOOM_PROPERTY } from "../../src/renderer/ui-zoom";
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

const css = readStylesCss().replace(/\/\*[\s\S]*?\*\//g, "").replace(/@import[^;]*;/g, "");
interface Rule { selector: string; order: number; body: string }
const rules: Rule[] = [];
for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
  for (const selector of match[1]!.split(",").map((s) => s.trim().replace(/\s+/g, " "))) if (selector && !selector.includes("@")) rules.push({ selector, order: rules.length, body: match[2]! });
}
const declarations = (body: string) => [...body.matchAll(/([\w-]+)\s*:\s*([^;]+)(?:;|$)/g)].map((m) => [m[1]!, m[2]!.trim()] as const);
/** Selector specificity as one number (ids, then classes / attributes / pseudo-classes, then types); :where() counts nothing, :not() / :is() / :has() their argument. */
function specificity(selector: string): number {
  const text = selector.replace(/:where\([^()]*\)/g, "").replace(/::[\w-]+/g, "").replace(/:(not|is|has)\(/g, " (");
  const ids = (text.match(/#[\w-]+/g) ?? []).length;
  const classes = (text.match(/\.[\w-]+|\[[^\]]*\]|:[\w-]+/g) ?? []).length;
  const types = (text.replace(/\[[^\]]*\]|[.#:][\w-]+/g, " ").match(/(^|[\s>+~(])[a-zA-Z][\w-]*/g) ?? []).length;
  return ids * 10000 + classes * 100 + types;
}

/** The sidebar's top area in a page with the lights (macOS) or without (Windows, Linux): opened with a search query, and folded. */
function page(lights: boolean) {
  const dom = new JSDOM(`<!doctype html><html${lights ? ` ${TRAFFIC_LIGHTS_ATTRIBUTE}` : ""}><body>
    <aside class="rail"><div class="rail-top drag"><button class="rail-toggle on" id="open-toggle"></button><div class="rail-search has-query" id="search"><input></div></div></aside>
    <aside class="rail-strip"><div class="rail-top drag" id="folded-top"><button class="rail-toggle" id="folded-toggle"></button></div></aside></body></html>`);
  const at = (id: string) => dom.window.document.getElementById(id)! as Element;
  return { root: dom.window.document.documentElement as Element, openToggle: at("open-toggle"), search: at("search"), foldedTop: at("folded-top"), foldedToggle: at("folded-toggle") };
}
/** The cascaded value of `property` for `element`: the matching rule with the highest specificity, the later one on a tie. */
function cascaded(element: Element, property: string): string {
  let best: { rank: number; order: number; value: string } | undefined;
  for (const rule of rules) {
    let hit = false;
    try { hit = element.matches(rule.selector); } catch { hit = false; }
    if (!hit) continue;
    for (const [name, value] of declarations(rule.body)) {
      if (name !== property) continue;
      const rank = specificity(rule.selector);
      if (!best || rank > best.rank || (rank === best.rank && rule.order >= best.order)) best = { rank, order: rule.order, value };
    }
  }
  if (!best) throw new Error(`no ${property} for ${element.outerHTML.slice(0, 80)}`);
  return best.value;
}
/** The custom properties the page root (html, with or without the lights attribute) gets from the stylesheet, in source order. */
const rootVars = (lights: boolean) => {
  const root = page(lights).root;
  const vars = new Map<string, string>();
  for (const rule of rules) if (root.matches(rule.selector)) for (const [name, value] of declarations(rule.body)) if (name.startsWith("--")) vars.set(name, value);
  return vars;
};
/** A length of this stylesheet (px, var(), calc() with + - * /) as CSS px at the given page zoom (--ui-zoom; undefined: not set at all). */
function cssPx(value: string, zoom: number | undefined, lights = true): number {
  const vars = rootVars(lights);
  if (zoom !== undefined) vars.set(UI_ZOOM_PROPERTY, String(zoom));
  let text = value;
  for (let round = 0; round < 12 && /var\(/.test(text); round++) {
    text = text.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*))?\)/g, (_all, name: string, fallback?: string) => vars.get(name) ?? fallback ?? "NaN");
  }
  text = text.replace(/calc/g, "").replace(/(-?\d*\.?\d+)px/g, "$1");
  if (!/^[\d+\-*/().\sNa]+$/.test(text)) throw new Error(`cannot evaluate ${value} -> ${text}`);
  return Function(`"use strict"; return (${text});`)() as number;
}
const mac = page(true);
const other = page(false);

describe("the sidebar toggle against the traffic lights (macOS: the page root has the lights attribute)", () => {
  it("assumes the platform's default light position: main.ts gives the window titleBarStyle hiddenInset and no trafficLightPosition", () => {
    const main = readFileSync(join(__dirname, "../../src/main/main.ts"), "utf8");
    expect(main).toMatch(/titleBarStyle:\s*process\.platform === "darwin" \? "hiddenInset"/);
    expect(main).not.toMatch(/trafficLightPosition|setWindowButtonPosition/);
    expect(readFileSync(join(__dirname, "../../src/main/browser-host.ts"), "utf8")).not.toMatch(/trafficLightPosition|setWindowButtonPosition/);
  });

  it("opened column: the toggle starts 8 to 12 points right of the green light at every page zoom", () => {
    for (const zoom of ZOOMS) {
      const start = cssPx(cascaded(mac.openToggle, "left"), zoom) * zoom;
      expect(start - LIGHTS_RIGHT, `zoom ${zoom.toFixed(4)}: toggle at ${start.toFixed(2)} pt, lights end at ${LIGHTS_RIGHT}`).toBeGreaterThanOrEqual(GAP.min);
      expect(start - LIGHTS_RIGHT, `zoom ${zoom.toFixed(4)}`).toBeLessThanOrEqual(GAP.max);
    }
  });

  it("opened column: the old fixed 78 px put the toggle under the green light at two presses of zoom out (the owner's screenshot)", () => {
    expect(78 * 1.2 ** -1 - LIGHTS_RIGHT).toBeLessThan(0);
    expect(cssPx(cascaded(mac.openToggle, "left"), 1.2 ** -1) * 1.2 ** -1).toBeGreaterThan(LIGHTS_RIGHT);
  });

  it("opened column: the search field that opens beside the toggle starts after the toggle with a small gap, not under it", () => {
    for (const zoom of ZOOMS) {
      const toggleEnd = cssPx(cascaded(mac.openToggle, "left"), zoom) + TOGGLE.width;
      const fieldStart = cssPx(cascaded(mac.search, "left"), zoom);
      expect(fieldStart - toggleEnd, `zoom ${zoom.toFixed(4)}`).toBeGreaterThanOrEqual(4);
      expect(fieldStart - toggleEnd, `zoom ${zoom.toFixed(4)}`).toBeLessThanOrEqual(10);
    }
  });

  it("folded strip: the toggle sits below the lights (the strip is 56 wide, the lights end at 72), 8 to 12 points under them, inside the strip", () => {
    for (const zoom of ZOOMS) {
      const top = cssPx(cascaded(mac.foldedToggle, "top"), zoom) * zoom;
      expect(top - LIGHTS.bottom, `zoom ${zoom.toFixed(4)}: toggle top ${top.toFixed(2)} pt, lights end at ${LIGHTS.bottom}`).toBeGreaterThanOrEqual(GAP.min);
      expect(top - LIGHTS.bottom, `zoom ${zoom.toFixed(4)}`).toBeLessThanOrEqual(GAP.max);
      const left = cssPx(cascaded(mac.foldedToggle, "left"), zoom);
      expect(left, `zoom ${zoom.toFixed(4)}`).toBeGreaterThanOrEqual(0);
      expect(left + TOGGLE.width, `zoom ${zoom.toFixed(4)}: folded toggle at left ${left}`).toBeLessThanOrEqual(FOLDED_STRIP_WIDTH);
    }
  });

  it("folded strip: the top area is tall enough to hold the lowered toggle, so the faces do not slide under it", () => {
    for (const zoom of ZOOMS) {
      const height = cssPx(cascaded(mac.foldedTop, "height"), zoom);
      const toggleBottom = cssPx(cascaded(mac.foldedToggle, "top"), zoom) + TOGGLE.height;
      expect(height, `zoom ${zoom.toFixed(4)}`).toBeGreaterThanOrEqual(toggleBottom);
      expect(height - toggleBottom, `zoom ${zoom.toFixed(4)}`).toBeLessThanOrEqual(10);
    }
  });

  it("the opened column's top area (height 40) and the toggle's size and top are unchanged", () => {
    expect(cascaded(mac.openToggle.parentElement!, "height")).toBe("40px");
    expect(cascaded(mac.openToggle, "width")).toBe(`${TOGGLE.width}px`);
    expect(cascaded(mac.openToggle, "height")).toBe(`${TOGGLE.height}px`);
    expect(cascaded(mac.openToggle, "top")).toBe("8px");
  });

  it("before the zoom is known (no --ui-zoom yet) the positions are those of zoom 1", () => {
    expect(rootVars(true).has(UI_ZOOM_PROPERTY)).toBe(false);
    expect(rootVars(false).has(UI_ZOOM_PROPERTY)).toBe(false);
    expect(cssPx(cascaded(mac.openToggle, "left"), undefined)).toBe(cssPx(cascaded(mac.openToggle, "left"), 1));
    expect(cssPx(cascaded(mac.foldedToggle, "top"), undefined)).toBe(cssPx(cascaded(mac.foldedToggle, "top"), 1));
  });
});

it("the lights' numbers live on the root only with the lights attribute, not as shell-wide :root tokens (Web/test/tokens.test.ts admits no new ones)", () => {
  for (const name of ["--traffic-end", "--traffic-bottom", "--traffic-gap", "--rail-toggle-left", "--rail-toggle-below"]) {
    expect(rootVars(true).has(name), name).toBe(true);
    expect(rootVars(false).has(name), name).toBe(false);
  }
});

describe("without the lights (Windows, Linux: a native title bar, nothing over the page) the old layout stays as it was", () => {
  it("opened: the toggle at 78, the search field at 112; folded: the toggle at 14 x 8 in a 40 px top area", () => {
    for (const zoom of [undefined, 1, 1.2 ** -1, 1.2]) {
      expect(cssPx(cascaded(other.openToggle, "left"), zoom, false)).toBe(78);
      expect(cssPx(cascaded(other.search, "left"), zoom, false)).toBe(112);
      expect(cssPx(cascaded(other.foldedToggle, "left"), zoom, false)).toBe(14);
      expect(cssPx(cascaded(other.foldedToggle, "top"), zoom, false)).toBe(8);
      expect(cssPx(cascaded(other.foldedTop, "height"), zoom, false)).toBe(40);
    }
  });
});

describe("uiZoomFrom: the page zoom from the preload's zoomFactor (webFrame.getZoomFactor())", () => {
  it("reads two presses of zoom out, zoom in, and no zoom, rounded to 4 places", () => {
    expect(uiZoomFrom(() => 1 / 1.2)).toBe(0.8333);
    expect(uiZoomFrom(() => 1.2 ** 0.5)).toBe(1.0954);
    expect(uiZoomFrom(() => 1.44)).toBe(1.44);
    expect(uiZoomFrom(() => 1)).toBe(1);
  });
  it("takes Chromium's whole range, 0.25 to 5", () => {
    expect(uiZoomFrom(() => 0.25)).toBe(0.25);
    expect(uiZoomFrom(() => 5)).toBe(5);
  });
  it("is 1 with no bridge function, a function that throws, or a value that is not a zoom", () => {
    for (const read of [undefined, null, 0.8, "0.8", {}]) expect(uiZoomFrom(read), String(read)).toBe(1);
    expect(uiZoomFrom(() => { throw new Error("gone"); })).toBe(1);
    for (const value of [Number.NaN, Infinity, -Infinity, 0, -1, 0.2499, 5.0001, "0.8", null, undefined]) expect(uiZoomFrom(() => value), String(value)).toBe(1);
  });
});

describe("followUiZoom: keeps --ui-zoom and the lights attribute on the page root", () => {
  const fake = (bridge: { platform?: unknown; zoomFactor?: unknown } | undefined) => {
    const listeners: Record<string, () => void> = {};
    const win = { botling: bridge, addEventListener: (type: string, fn: () => void) => { listeners[type] = fn; }, removeEventListener: (type: string, fn: () => void) => { if (listeners[type] === fn) delete listeners[type]; } };
    const props = new Map<string, string>();
    const attributes = new Map<string, string>();
    const root = { style: { setProperty: (name: string, value: string) => { props.set(name, value); } }, setAttribute: (name: string, value: string) => { attributes.set(name, value); } };
    return { win, root, props, attributes, listeners };
  };
  it("macOS: sets the lights attribute, and the zoom at once and again on every resize (a zoom step resizes the page in css px)", () => {
    let zoom = 1;
    const { win, root, props, attributes, listeners } = fake({ platform: "darwin", zoomFactor: () => zoom });
    followUiZoom(win, root);
    expect(attributes.get(TRAFFIC_LIGHTS_ATTRIBUTE)).toBe("");
    expect(props.get(UI_ZOOM_PROPERTY)).toBe("1");
    zoom = 1 / 1.2;
    listeners.resize!();
    expect(props.get(UI_ZOOM_PROPERTY)).toBe("0.8333");
    zoom = 1;
    listeners.resize!();
    expect(props.get(UI_ZOOM_PROPERTY)).toBe("1");
  });
  it("starts at the zoom the page already has and stops listening when told", () => {
    const { win, root, props, listeners } = fake({ platform: "darwin", zoomFactor: () => 1.2 });
    const stop = followUiZoom(win, root);
    expect(props.get(UI_ZOOM_PROPERTY)).toBe("1.2");
    expect(Object.keys(listeners)).toEqual(["resize"]);
    stop();
    expect(Object.keys(listeners)).toEqual([]);
  });
  it("Windows, Linux, or no platform: no lights attribute (the zoom is still kept)", () => {
    for (const platform of ["win32", "linux", undefined, "Darwin"]) {
      const { win, root, props, attributes } = fake({ platform, zoomFactor: () => 1.2 });
      followUiZoom(win, root);
      expect(attributes.has(TRAFFIC_LIGHTS_ATTRIBUTE), String(platform)).toBe(false);
      expect(props.get(UI_ZOOM_PROPERTY)).toBe("1.2");
    }
  });
  it("no bridge (the page opened outside the app): zoom 1 and no lights attribute", () => {
    const { win, root, props, attributes } = fake(undefined);
    followUiZoom(win, root);
    expect(props.get(UI_ZOOM_PROPERTY)).toBe("1");
    expect(attributes.size).toBe(0);
  });
});

describe("the preload gives the app page its zoom factor (webFrame.getZoomFactor), read fresh on each call; child frames get none", () => {
  afterEach(() => { vi.doUnmock("electron"); vi.unstubAllGlobals(); vi.resetModules(); });
  const load = async (isMainFrame: boolean) => {
    vi.resetModules();
    const state = { zoom: 1, exposed: null as Record<string, unknown> | null };
    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld: (name: string, api: Record<string, unknown>) => { if (name === "botling") state.exposed = api; } },
      ipcRenderer: { on: () => undefined, send: () => undefined, invoke: () => Promise.resolve() },
      webUtils: { getPathForFile: () => "" },
      webFrame: { getZoomFactor: () => state.zoom },
    }));
    vi.stubGlobal("process", { ...process, isMainFrame, argv: [] });
    await import("../../src/preload/preload");
    return state;
  };
  it("main frame: zoomFactor() returns the current zoom", async () => {
    const state = await load(true);
    const read = state.exposed!.zoomFactor as () => number;
    expect(read()).toBe(1);
    state.zoom = 1 / 1.2;
    expect(read()).toBe(1 / 1.2);
  });
  it("child frame: no zoomFactor", async () => {
    const state = await load(false);
    expect(state.exposed).not.toBeNull();
    expect("zoomFactor" in state.exposed!).toBe(false);
  });
});

describe("the app page starts following the zoom as soon as it loads", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });
  it("main.tsx imports ui-zoom before the app renders", () => {
    const main = readFileSync(join(__dirname, "../../src/renderer/main.tsx"), "utf8");
    expect(main.indexOf('import "./ui-zoom";')).toBeGreaterThanOrEqual(0);
    expect(main.indexOf('import "./ui-zoom";')).toBeLessThan(main.indexOf("createRoot("));
  });
  it("importing the module marks the page root and sets --ui-zoom from window.botling", async () => {
    vi.resetModules();
    const props = new Map<string, string>();
    const attributes = new Map<string, string>();
    const listeners: string[] = [];
    vi.stubGlobal("window", { botling: { platform: "darwin", zoomFactor: () => 1 / 1.2 }, addEventListener: (type: string) => { listeners.push(type); }, removeEventListener: () => undefined });
    vi.stubGlobal("document", { documentElement: { style: { setProperty: (name: string, value: string) => { props.set(name, value); } }, setAttribute: (name: string, value: string) => { attributes.set(name, value); } } });
    await import("../../src/renderer/ui-zoom");
    expect(attributes.get(TRAFFIC_LIGHTS_ATTRIBUTE)).toBe("");
    expect(props.get(UI_ZOOM_PROPERTY)).toBe("0.8333");
    expect(listeners).toEqual(["resize"]);
  });
});
