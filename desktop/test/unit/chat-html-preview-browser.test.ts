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
      arg && typeof arg === "object" && "limit" in arg ? { tabs: [], total: 0 }
        : { height: 581, width: 320, textOverflow: false, clipped: false, warnings: [] }),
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
  Reflect.deleteProperty(Element.prototype, "checkVisibility");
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
  // Ordinary boxes: 100×20. Tests that probe visually hidden text give their own sizes.
  const box = (width = 100, height = 20) => foreign<DOMRect>({ x: 0, y: 0, top: 0, left: 0, width, height, right: width, bottom: height });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() => box());
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(100);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(20);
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
  const toDataURL = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,c2hlZXQ=");
  const warnings = diagnostics();
  return { page, labels, drawn, warnings, box, toDataURL, capture: () => captureHtmlPreview(html, "light", warnings, () => true, load) };
}

// The kit's CSS, as checkVisibility sees it: a .bt-panel shows when its group's radio of the same position is checked.
function kitVisibility() {
  Object.defineProperty(Element.prototype, "checkVisibility", { configurable: true, value(this: Element) {
    for (let panel = this.closest(".bt-panel"); panel; panel = panel.parentElement!.closest(".bt-panel")) {
      const tabs = panel.parentElement!.parentElement!;
      const inputs = [...tabs.children].filter(child => child instanceof HTMLInputElement);
      const shown = Math.max(0, inputs.findIndex(input => input.checked));
      if ([...panel.parentElement!.children].indexOf(panel) !== shown) return false;
    }
    return true;
  } });
}

it("captures all three kit tabs at 728px, checks them at 360px and reserves only the tallest desktop state", async () => {
  const { page, labels, drawn, warnings, capture } = cardRuntime(`<div data-bt-tabs>
    <input type="radio" name="T" id="a" checked><input type="radio" name="T" id="b"><input type="radio" name="T" id="c">
    <div role="tablist"><label role="tab" for="a">甲</label><label role="tab" for="b">乙</label><label role="tab" for="c">丙</label></div>
    <div class="bt-panels"><p style="overflow-y:hidden">Text</p></div></div>`);
  const result = await capture();
  expect(result.contentHeight).toBe(550);
  expect(result.screenshotHeight).toBe(550);
  expect(result.png.toString()).toBe("sheet");
  expect(page.screenshot).toHaveBeenCalledTimes(3);
  expect(drawn).toEqual([110, 550, 110]);
  expect(labels).toEqual(["728px · 甲", "728px · 乙", "728px · 丙"]);
  expect(result.sheet).toEqual({ width: 728, height: 3 * 32 + 770, scale: 1 });
  expect(result.states?.map(s => [s.width, s.contentHeight])).toEqual([[728, 110], [728, 550], [728, 110], [360, 310], [360, 750], [360, 310]]);
  expect(result.states?.[1]).toEqual({ label: "乙", width: 728, contentHeight: 550, warnings: [] });
  expect(result.states?.[4]).toEqual({ label: "乙", width: 360, contentHeight: 750, warnings: [
    expect.stringContaining("overflows"), expect.stringContaining("clipped"),
  ] });
  // State warnings stay in states[]; the console keeps the author's messages and the tool's own notes.
  expect(warnings.console).toEqual([]);
});

// Tab markup as the old chart kit gallery wrote it (cards that copied it keep it, with their own CSS): four outer tabs,
// the fourth panel holds a nested group.
const gallery = `<div class="bt-tabs" data-bt-tabs>
  <input type="radio" name="kit" id="kit-1" checked>
  <input type="radio" name="kit" id="kit-2">
  <input type="radio" name="kit" id="kit-3">
  <input type="radio" name="kit" id="kit-4">
  <div class="bt-tabbar" role="tablist"><label for="kit-1" role="tab">文字與卡片</label><label for="kit-2" role="tab">流程與步驟</label><label for="kit-3" role="tab">數字與對照</label><label for="kit-4" role="tab">標籤頁</label></div>
  <div class="bt-panels">
<div class="bt-panel" role="tabpanel"><h3 class="bt-h">段首與標題</h3></div>
<div class="bt-panel" role="tabpanel"><h3 class="bt-h">流程</h3></div>
<div class="bt-panel" role="tabpanel"><h3 class="bt-h">數字</h3></div>
<div class="bt-panel" role="tabpanel">
<h3 class="bt-h">標籤頁 <small>bt-tabs，只用 CSS；每組最多 10 頁，name 各組不同</small></h3>
<div class="g-demo">
<div class="bt-tabs" data-bt-tabs>
  <input type="radio" name="demo" id="demo-1" checked>
  <input type="radio" name="demo" id="demo-2">
  <input type="radio" name="demo" id="demo-3">
  <div class="bt-tabbar" role="tablist"><label for="demo-1" role="tab">結論</label><label for="demo-2" role="tab">方案比較</label><label for="demo-3" role="tab">細節</label></div>
  <div class="bt-panels">
    <div class="bt-panel" role="tabpanel"><p class="bt-lead">選方案 B：多半天工，換來可重用的套件。</p></div>
    <div class="bt-panel" role="tabpanel"><div class="bt-grid"><div class="bt-card"><h4 class="bt-h">方案 A</h4></div></div></div>
    <div class="bt-panel" role="tabpanel"><ol class="bt-steps"><li><div>寫 kit.css</div><span class="bt-time">半天</span></li></ol></div>
  </div>
</div>
</div>
</div>
  </div>
</div>`;

it("shoots every tab of the old kit gallery markup once, opening the outer tab that holds the nested group", async () => {
  const { page, labels, capture } = cardRuntime(gallery);
  kitVisibility();
  const shown: string[] = [];
  page.screenshot.mockImplementation(async () => {
    shown.push([...document.querySelectorAll<HTMLInputElement>("input:checked")].map(input => input.id).join());
    return Buffer.from("100");
  });
  const { states } = await capture();
  expect(labels).toEqual(["文字與卡片", "流程與步驟", "數字與對照", "標籤頁", "標籤頁 / 方案比較", "標籤頁 / 細節"].map(l => `728px · ${l}`));
  expect(shown).toEqual(["kit-1,demo-1", "kit-2,demo-1", "kit-3,demo-1", "kit-4,demo-1", "kit-4,demo-2", "kit-4,demo-3"]);
  expect(states?.filter(s => s.width === 360)).toHaveLength(6);
});

it("takes every tab of independent groups once and splits the cap of 12 between groups", async () => {
  const { capture, warnings } = cardRuntime(`
    <input type="radio" name="constructor" id="ra" checked><label for="ra">A</label>
    <input type="radio" name="constructor" id="rb"><label for="rb">B</label>
    <div role="tablist">${Array.from({ length: 12 }, (_, i) => `<button type="button" role="tab">${i + 1}</button>`).join("")}</div>`);
  Object.defineProperty(Element.prototype, "checkVisibility", { configurable: true, value: () => true });
  const clicked = new Set<string>();
  for (const button of document.querySelectorAll("button")) button.onclick = () => { clicked.add(button.textContent!); };
  const { states } = await capture();
  // The tab list's first tab is already in both radio states, so 2 + 11 = 13 states; the cap keeps both groups.
  expect(states?.filter(s => s.width === 728).map(s => s.label)).toEqual(["A", "B", ...Array.from({ length: 10 }, (_, i) => String(i + 2))]);
  expect([...clicked]).toEqual(Array.from({ length: 10 }, (_, i) => String(i + 2)));
  expect(warnings.console).toEqual(["warning: Tab preview capped at 12 of 13 tab states. Heights cover captured states only."]);
});

it("never clicks links, inert, disabled or form-submitting tabs (t2, t4)", async () => {
  const { capture } = cardRuntime(`<div role="tablist"><button type="button" role="tab">One</button><button type="button" role="tab">Two</button>
    <a href="#away" role="tab">Link</a><button type="button" role="tab" disabled>Off</button>
    <button type="button" role="tab" aria-disabled="true">Dim</button><span inert><button type="button" role="tab">Inert</button></span></div>
    <form><div role="tablist"><button role="tab">Send A</button><button role="tab">Send B</button></div></form>`);
  const clicked: string[] = [];
  for (const control of document.querySelectorAll<HTMLElement>("[role=tab]")) control.addEventListener("click", event => {
    clicked.push(control.textContent!);
    event.preventDefault();
  });
  const { states } = await capture();
  expect(states?.filter(s => s.width === 728).map(s => s.label)).toEqual(["One", "Two"]);
  expect(new Set(clicked)).toEqual(new Set(["One", "Two"]));
});

it("finds a tab by its label when a script rebuilds the tab bar and says so (L3)", async () => {
  const { page, capture } = cardRuntime(`<div role="tablist">${["A", "B", "C"].map(t => `<button type="button" role="tab">${t}</button>`).join("")}</div>`);
  const clicked: string[] = [];
  for (const button of document.querySelectorAll("button")) button.onclick = () => { clicked.push(button.textContent!); };
  const evaluate = page.evaluate.getMockImplementation()!;
  page.evaluate.mockImplementation(async (fn, arg) => {
    const result = await evaluate(fn, arg);
    // After the tabs are found: drop "A" and reverse the bar, so "B" keeps its place and "C" moves.
    if (arg && typeof arg === "object" && "limit" in arg) {
      const bar = document.querySelector("[role=tablist]")!;
      bar.replaceChildren(...[...bar.children].reverse().filter(button => button.textContent !== "A"));
    }
    return result;
  });
  const { states } = await capture();
  expect(clicked.slice(0, 2)).toEqual(["B", "C"]);
  expect(states?.slice(0, 3).map(s => s.warnings)).toEqual([
    ['Tab "A" disappeared; this state was taken without clicking it.'], [], ['Tab "C" moved; matched it by its label.'],
  ]);
});

it("does not warn about visually hidden text, but does about text cut at the edge (L4)", async () => {
  const { warnings, box, capture } = cardRuntime(`<span class="sr-only" style="overflow:hidden">Skip to chart</span>
    <span class="off">Off screen</span><span class="cut">Cut</span>`);
  const hidden = document.querySelector(".sr-only")!;
  vi.mocked(Element.prototype.getBoundingClientRect).mockImplementation(function (this: Element) { return this === hidden ? box(1, 1) : box(); });
  vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) { return this === hidden ? 1 : 100; });
  Object.defineProperty(document.body, "scrollWidth", { configurable: true, get: () => innerWidth });
  Object.defineProperty(hidden, "scrollWidth", { get: () => 120 });
  let cut = false;
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value(this: Range) {
    const owner = this.startContainer.parentElement!;
    if (owner === hidden) return [{ left: 0, right: 120 }];
    if (owner.matches(".off")) return [{ left: -9999, right: -9900 }];
    return owner.matches(".cut") && cut ? [{ left: -20, right: 40 }] : [];
  } });
  await capture();
  expect(warnings.console).toEqual([]);
  cut = true;
  warnings.console.length = 0;
  await capture();
  expect(warnings.console).toEqual(["warning: 728px: Text extends past the edge of the frame.", "warning: 360px: Text extends past the edge of the frame."]);
});

it("stops taking tab states at the time budget and composes the ones taken", async () => {
  vi.useFakeTimers();
  const { page, labels, warnings, capture } = cardRuntime(`<div role="tablist">${["1", "2", "3", "4"].map(t => `<button type="button" role="tab">${t}</button>`).join("")}</div>`);
  page.screenshot.mockImplementation(async () => {
    vi.setSystemTime(Date.now() + 2_500);
    return Buffer.from("100");
  });
  const result = await capture();
  expect(labels).toEqual(["728px · 1", "728px · 2", "728px · 3"]);
  expect(result.states).toHaveLength(3);
  expect(warnings.console).toEqual([
    "warning: Tab preview stopped at the 6 s time budget after 3 of 4 tab states. Heights cover captured states only.",
    "warning: The 360px checks stopped at the 6 s time budget after 0 of 3 states.",
  ]);
});

it("stops at the screenshot byte budget and refuses one screenshot over 3 MB (b1)", async () => {
  const { page, capture, warnings } = cardRuntime(`<div role="tablist">${["1", "2", "3"].map(t => `<button type="button" role="tab">${t}</button>`).join("")}</div>`);
  page.screenshot.mockResolvedValue(Buffer.alloc(3 * 1024 * 1024));
  const { states } = await capture();
  expect(states?.filter(s => s.width === 728)).toHaveLength(2);
  expect(warnings.console).toEqual([
    "warning: Tab preview stopped at the 8 MB screenshot budget after 2 of 3 tab states. Heights cover captured states only.",
  ]);
  page.screenshot.mockResolvedValue(Buffer.alloc(3 * 1024 * 1024 + 1));
  await expect(capture()).rejects.toThrow("Preview exceeds image size limit.");
});

it("scales a tall sheet once, says so, and retries a too large sheet only once (t3)", async () => {
  const { page, capture, warnings, toDataURL } = cardRuntime(`<div role="tablist">${["1", "2", "3"].map(t => `<button type="button" role="tab">${t}</button>`).join("")}</div>`);
  Object.defineProperty(document.body, "scrollHeight", { configurable: true, get: () => 2400 });
  page.screenshot.mockResolvedValue(Buffer.from("2000"));
  const result = await capture();
  expect(result.sheet).toEqual({ width: Math.ceil(728 * 4000 / 6096), height: 4000, scale: 0.66 });
  expect(result.screenshotHeight).toBe(2000);
  expect(warnings.console).toContainEqual("warning: The tab sheet is scaled to 0.66×. Each state's exact height is in states[].contentHeight.");
  toDataURL.mockClear();
  toDataURL.mockReturnValue("data:image/png;base64," + "A".repeat(4 * 1024 * 1024 + 4));
  await expect(capture()).rejects.toThrow("Preview exceeds image size limit.");
  expect(toDataURL).toHaveBeenCalledTimes(2);
});

it("refuses a desktop state taller than the chat frame limit (b2)", async () => {
  const { capture } = cardRuntime("<p>Tall</p>");
  Object.defineProperty(document.body, "scrollHeight", { configurable: true, get: () => 4097 });
  await expect(capture()).rejects.toThrow("Preview exceeds height limit.");
  Object.defineProperty(document.body, "scrollHeight", { configurable: true, get: () => 4096 });
  await expect(capture()).resolves.toMatchObject({ contentHeight: 4096, screenshotHeight: 2000 });
});

it("only warns for phone overflow on a document without tabs", async () => {
  const { page, warnings, capture } = cardRuntime("<p>Plain</p>");
  expect((await capture()).contentHeight).toBe(110);
  expect(page.screenshot).toHaveBeenCalledOnce();
  expect(warnings.console).toContainEqual(expect.stringContaining("360px"));
});

it("waits for data reads that are still out, and says so when it stops waiting", async () => {
  vi.useFakeTimers();
  for (const [left, warned] of [[3, false], [Infinity, true]] as const) {
    const { page, context, load } = runtime();
    Object.assign(context, { addInitScript: vi.fn(async () => {}) });
    Object.assign(page, { context: () => ({ newCDPSession: async () => ({ send: async () => ({ result: { objectId: "1" } }) }) }) });
    page.evaluateHandle.mockImplementation(async () => ({ evaluate: async () => 1 }));
    const measured = page.evaluate.getMockImplementation()!;
    page.evaluate.mockImplementation(async (fn, arg) => String(fn).includes("botlingReading")
      ? (fn as (limit: unknown) => unknown)(arg) : measured(fn, arg));
    let asked = 0;
    vi.stubGlobal("botlingReading", () => asked++ < left ? 1 : 0);
    const warnings = diagnostics();
    const result = captureHtmlPreview("<p>x</p>", "light", warnings, () => true, load, [{ name: "d", path: "/tmp/d" }]);
    await vi.advanceTimersByTimeAsync(7_000);
    await expect(result).resolves.toMatchObject({ contentHeight: 581 });
    expect(warnings.console.some((line: string) => line.includes("Stopped waiting"))).toBe(warned);
  }
});

it("waits for what a tab reads when it is opened before it measures that tab", async () => {
  vi.useFakeTimers();
  const { page, context, load } = runtime();
  Object.assign(context, { addInitScript: vi.fn(async () => {}) });
  Object.assign(page, { context: () => ({ newCDPSession: async () => ({ send: async () => ({ result: { objectId: "1" } }) }) }) });
  page.evaluateHandle.mockImplementation(async () => ({ evaluate: async () => 1 }));
  let out = 0;
  vi.stubGlobal("botlingReading", () => out > 0 ? out-- : 0);
  page.evaluate.mockImplementation(async (fn, arg) => {
    if (String(fn).includes("botlingReading")) return (fn as (limit: unknown) => unknown)(arg);
    const given = (arg ?? {}) as { limit?: number; shots?: unknown; targets?: unknown[] };
    if (given.shots) return { png: "", width: 1, height: 1, scale: 1 };
    if (given.limit) return { tabs: [{ label: "A", targets: [{ index: 0, name: "A", label: "A" }] }], total: 1 };
    // Opening the tab starts a read; until it ends the tab is short.
    if (given.targets?.length) out = 3;
    return { height: out ? 100 : 500, width: 320, textOverflow: false, clipped: false, warnings: [] };
  });
  const warnings = diagnostics();
  const result = captureHtmlPreview("<p>x</p>", "light", warnings, () => true, load, [{ name: "d", path: "/tmp/d" }]);
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(result).resolves.toMatchObject({ states: [{ width: 728, contentHeight: 500 }, { width: 360, contentHeight: 500 }] });
  expect(warnings.console).toEqual([]);
});
