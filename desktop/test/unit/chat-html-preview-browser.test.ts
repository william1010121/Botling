// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { Route } from "playwright-core";
import { captureHtmlPreview } from "../../src/core/app-tools/html-preview-browser";
import { fake, foreign } from "../helpers/typed-fakes";

function runtime() {
  const png = Buffer.from("PNG fixture");
  const server = { wsEndpoint: () => "ws://preview", close: vi.fn(async () => {}), kill: vi.fn(async () => {}) };
  const page = {
    on: vi.fn(), goto: vi.fn(async () => {}),
    evaluate: vi.fn(async (_fn: unknown, arg: unknown): Promise<unknown> =>
      arg && typeof arg === "object" && "limit" in arg ? { tabs: [], capped: false } : { height: 581, width: 320, textOverflow: false }),
    screenshot: vi.fn(async () => png),
    setViewportSize: vi.fn(async (_size: { width: number; height: number }) => {}),
    evaluateHandle: vi.fn(async (_snapshot: () => unknown) => ({
      evaluate: async (_measure: (value: unknown) => Promise<number>) => 1,
    })),
  };
  const context = {
    route: vi.fn<(pattern: string, handle: (route: Route) => Promise<void>) => Promise<void>>(async () => {}),
    newPage: vi.fn(async () => page),
  };
  const chromium = { launchServer: vi.fn(async () => server), connect: vi.fn(async () => ({ newContext })) };
  const newContext = vi.fn(async () => context);
  const load = () => fake<typeof import("playwright-core")>({ chromium: foreign<typeof import("playwright-core").chromium>(chromium) });
  return { png, page, context, chromium, newContext, server, load };
}
const diagnostics = () => ({ console: [], pageErrors: [], blockedRequests: 0 });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("uses a fixed, offline sandbox, blocks other routes and crops the measured height", async () => {
  const { png, page, chromium, newContext, context, server, load } = runtime();
  const warnings = diagnostics();
  const html = "<p>Chart</p>";
  await expect(captureHtmlPreview(html, "light", warnings, () => true, load)).resolves.toEqual({
    contentHeight: 581, screenshotHeight: 581, png,
  });
  expect(chromium.launchServer).toHaveBeenCalledWith(expect.objectContaining({
    headless: true, chromiumSandbox: true, timeout: 10_000,
    args: expect.arrayContaining(["--host-resolver-rules=MAP * ~NOTFOUND"]),
  }));
  expect(newContext).toHaveBeenCalledWith(expect.objectContaining({
    viewport: { width: 728, height: 2000 }, colorScheme: "light", offline: true, serviceWorkers: "block", acceptDownloads: false,
  }));
  expect(page.screenshot).toHaveBeenCalledWith(expect.objectContaining({ clip: { x: 0, y: 0, width: 728, height: 581 } }));
  const handle = context.route.mock.calls[0][1];
  const fulfill = vi.fn(), abort = vi.fn();
  const route = (url: string) => fake<Route>({ request: () => fake<ReturnType<Route["request"]>>({
    url: () => url, isNavigationRequest: () => true,
  }), fulfill, abort });
  await handle(route("http://render.invalid/"));
  expect(fulfill).toHaveBeenCalledOnce();
  expect(fulfill).toHaveBeenCalledWith(expect.objectContaining({
    body: html, headers: expect.objectContaining({ "Content-Security-Policy": expect.stringContaining("sandbox allow-scripts; default-src 'none'") }),
  }));
  await handle(route("https://example.com/"));
  expect(abort).toHaveBeenCalledWith("blockedbyclient");
  expect(warnings.blockedRequests).toBe(1);
  expect(server.close).toHaveBeenCalledOnce();
  expect(server.kill).not.toHaveBeenCalled();
});

it("bounds hostile rendering and waits for cleanup before the next queued request", async () => {
  vi.useFakeTimers();
  const first = runtime(), next = runtime();
  first.page.evaluate.mockImplementationOnce(() => new Promise(() => {}));
  first.server.close.mockImplementationOnce(() => new Promise(() => {}));
  const firstResult = captureHtmlPreview("<p>First</p>", "dark", diagnostics(), () => true, first.load);
  const firstError = firstResult.catch(error => error);
  const nextResult = captureHtmlPreview("<p>Next</p>", "dark", diagnostics(), () => true, next.load);
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(9_999);
  expect(first.page.evaluate).toHaveBeenCalledOnce();
  expect(first.server.close).not.toHaveBeenCalled();
  expect(next.chromium.launchServer).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(first.server.close).toHaveBeenCalledOnce();
  expect(next.chromium.launchServer).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await firstError).toMatchObject({ message: "HTML preview timed out." });
  expect(first.server.kill).toHaveBeenCalledOnce();
  await expect(nextResult).resolves.toMatchObject({ contentHeight: 581 });
  expect(next.server.close).toHaveBeenCalledOnce();
});

it.each([
  { chart: "a fixed viewBox scaled to fit", horizontalOnly: false, redraw: false, warns: true },
  { chart: "a chart redrawn by ResizeObserver", horizontalOnly: false, redraw: true, warns: false },
  { chart: "a sparkline stretched along one axis", horizontalOnly: true, redraw: false, warns: false },
])("detects scaling for $chart after resizing the viewport", async ({ horizontalOnly, redraw, warns }) => {
  const { page, load } = runtime();
  let width = 728;
  let viewBoxWidth = 728;
  let frames = 0;
  const svg = {
    isConnected: true,
    getScreenCTM: () => ({ a: width / viewBoxWidth, d: horizontalOnly ? 1 : width / viewBoxWidth }),
  };
  const querySelectorAll = vi.fn(() => [svg]);
  vi.stubGlobal("document", { querySelectorAll });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    queueMicrotask(() => {
      // The observer redraws between the first and second animation frames.
      if (++frames === 2 && redraw) viewBoxWidth = width;
      callback(0);
    });
    return 0;
  });
  page.setViewportSize.mockImplementation(async size => { width = size.width; });
  page.evaluateHandle.mockImplementationOnce(async snapshot => {
    const value = snapshot();
    return { evaluate: measure => measure(value) };
  });

  const warnings = diagnostics();
  await captureHtmlPreview('<svg viewBox="0 0 728 300" width="100%"></svg>', "light", warnings, () => true, load);
  expect(querySelectorAll).toHaveBeenCalledWith("svg[viewBox]");
  expect(page.setViewportSize).toHaveBeenCalledWith({ width: 1000, height: 2000 });
  expect(page.setViewportSize.mock.invocationCallOrder[0]).toBeGreaterThan(page.screenshot.mock.invocationCallOrder[0]!);
  expect(frames).toBe(2);
  expect(warnings.console).toEqual(warns ? [
    "warning: An SVG scales its viewBox with the frame: in a 1000px chat column it and its text grow 1.37×. Size it in pixels or lay it out with HTML.",
  ] : []);
});

// Run the browser callbacks against real DOM controls. Supply the metrics, PNG decoder
// and 2D operations that jsdom lacks, observing which state is drawn in each slot.
function cardRuntime(html: string) {
  const { page, load } = runtime();
  document.body.innerHTML = html;
  document.documentElement.style.paddingBottom = "0px";
  Object.defineProperty(document, "fonts", { configurable: true, value: { ready: Promise.resolve() } });
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => callback(0));
  vi.stubGlobal("innerWidth", 728);
  page.setViewportSize.mockImplementation(async size => { vi.stubGlobal("innerWidth", size.width); });
  page.evaluate.mockImplementation(async (fn, arg) => {
    if (typeof fn !== "function") throw new Error("Missing browser callback");
    return fn(arg);
  });
  const height = () => (document.querySelector("#b:checked") ? 550 : 110) + (innerWidth === 360 ? 200 : 0);
  Object.defineProperties(document.body, {
    scrollHeight: { configurable: true, get: height },
    scrollWidth: { configurable: true, get: () => Math.max(innerWidth, 400) },
  });
  const clip = document.querySelector("p");
  if (clip) Object.defineProperty(clip, "scrollHeight", { get: () => innerWidth === 360 ? 60 : 0 });
  page.screenshot.mockImplementation(async () => Buffer.from(String(height())));
  vi.stubGlobal("Image", class {
    src = "";
    height = 0;
    async decode() { this.height = Number(Buffer.from(this.src.split(",")[1], "base64").toString()); }
  });
  const labels: string[] = [], drawn: number[] = [];
  const canvas = {
    fillText: (text: string) => labels.push(text), drawImage: (image: HTMLImageElement) => drawn.push(image.height),
    scale: vi.fn(), fillRect: vi.fn(),
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(foreign<CanvasRenderingContext2D>(canvas));
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,c2hlZXQ=");
  const warnings = diagnostics();
  return { page, labels, drawn, warnings, capture: () => captureHtmlPreview(html, "light", warnings, () => true, load) };
}

it("clicks all three kit tabs at both widths and reserves only the tallest desktop state", async () => {
  const { labels, drawn, capture } = cardRuntime(`<div data-bt-tabs>
    <input type="radio" name="T" id="a" checked><input type="radio" name="T" id="b"><input type="radio" name="T" id="c">
    <div role="tablist"><label role="tab" for="a">甲</label><label role="tab" for="b">乙</label><label role="tab" for="c">丙</label></div>
    <div class="bt-panels"><p style="overflow-y:hidden">Text</p></div></div>`);
  const result = await capture();
  expect(result.contentHeight).toBe(550);
  expect(result.png.toString()).toBe("sheet");
  expect(drawn).toEqual([110, 550, 110, 310, 750, 310]);
  expect(labels).toEqual(["728px · 甲", "728px · 乙", "728px · 丙", "360px · 甲", "360px · 乙", "360px · 丙"]);
  expect(result.states?.map(s => s.contentHeight)).toEqual(drawn);
  expect(result.states?.[1]).toEqual({ label: "乙", width: 728, contentHeight: 550, warnings: [] });
  expect(result.states?.[4]).toEqual({ label: "乙", width: 360, contentHeight: 750, warnings: [
    expect.stringContaining("overflows"), expect.stringContaining("clipped"),
  ] });
});

it("combines independent radio labels and ARIA tabs and caps distinct combinations", async () => {
  const { capture, warnings } = cardRuntime(`
    <input type="radio" name="constructor" id="a" checked><label for="a">A</label>
    <input type="radio" name="constructor" id="b"><label for="b">B</label>
    <div role="tablist">${[1,2,3,4,5].map(i => `<button role="tab">${i}</button>`).join("")}</div>`);
  const clicked = new Set<string>();
  for (const button of document.querySelectorAll("button")) button.onclick = () => { clicked.add(button.textContent!); };
  const { states } = await capture();
  expect(clicked.size).toBe(5);
  expect(states).toHaveLength(16);
  expect(new Set(states?.map(s => s.label)).size).toBe(8);
  expect(warnings.console).toContainEqual(expect.stringContaining("capped at 8"));
});

it("only warns for phone overflow on a document without tabs", async () => {
  const { page, warnings, capture } = cardRuntime("<p>Plain</p>");
  expect((await capture()).contentHeight).toBe(110);
  expect(page.screenshot).toHaveBeenCalledOnce();
  expect(warnings.console).toContainEqual(expect.stringContaining("360px"));
});
