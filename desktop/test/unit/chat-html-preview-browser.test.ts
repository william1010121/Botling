import { afterEach, expect, it, vi } from "vitest";
import type { Route } from "playwright-core";
import { captureHtmlPreview } from "../../src/core/app-tools/html-preview-browser";
import { fake, foreign } from "../helpers/typed-fakes";

function runtime() {
  const png = Buffer.from("PNG fixture");
  const server = { wsEndpoint: () => "ws://preview", close: vi.fn(async () => {}), kill: vi.fn(async () => {}) };
  const page = {
    on: vi.fn(), goto: vi.fn(async () => {}),
    evaluate: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ height: 581, width: 728, textOverflow: false })),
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
