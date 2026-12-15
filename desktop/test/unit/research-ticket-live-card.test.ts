// @vitest-environment jsdom
// A worker's live progress card in the view (botling.tickets/src/live-card.ts): the frame's sandbox and policy (a
// boundary: each attribute and directive has a test that fails when it is loosened), what a post carries, the messages
// the view takes from the card (only from its own frame), and the view's cards by ticket (load once, keep the same frame
// across pushes, draw the default on a failure).
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LiveReading } from "../../src/contract/live-source";
import { offlinePolicy } from "../../src/contract/html-render";
import {
  CARD_BOOT, CARD_CSP, CARD_FIRST_HEIGHT, CARD_LINES, CARD_MAX_HEIGHT, CARD_RETRIES, CARD_SANDBOX, LiveCards, cardData, cardDocument, cardPosts, lastJson, liveCard,
  themeOf, type CardTheme,
} from "../../builtin-plugins/botling.tickets/src/live-card";

const THEME: CardTheme = { mode: "light", vars: { "--text": "#111", "--line": "rgba(0,0,0,.1)" } };
const reading = (tail?: string[], extra: Partial<LiveReading> = {}): LiveReading => ({
  source: "ssh:h:/run.log", status: "ok", error: null, readAt: 1765760400000, approval: null,
  progress: { kind: "steps", current: 3, total: 5, percent: 60, detail: "page 3/5", lines: ["p2", "p3"] },
  ...(tail === undefined ? {} : { tail }), ...extra,
});

afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("the card's frame and document", () => {
  it("is sandboxed with scripts only: never same-origin, forms, popups, modals or top navigation", () => {
    const card = liveCard("<p>x</p>", { theme: THEME });
    expect(CARD_SANDBOX).toBe("allow-scripts");
    expect(card.element.getAttribute("sandbox")).toBe("allow-scripts");
    expect(card.element.getAttribute("sandbox")!.split(/\s+/)).not.toContain("allow-same-origin");
    expect(card.element.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(card.element.style.height).toBe(CARD_FIRST_HEIGHT + "px");
    card.dispose();
  });

  it("starts with an offline policy, before the boot script and any of the worker's markup", () => {
    expect(offlinePolicy(CARD_CSP)).toBe(true);
    const directives = new Map(CARD_CSP.split(";").map(part => part.trim().split(/\s+/)).map(([name, ...sources]) => [name!, sources]));
    expect(directives.get("default-src")).toEqual(["'none'"]);
    expect(directives.get("script-src")).toEqual(["'unsafe-inline'"]);
    expect(directives.get("style-src")).toEqual(["'unsafe-inline'"]);
    expect(directives.get("img-src")).toEqual(["data:"]);
    for (const name of ["connect-src", "frame-src", "worker-src", "object-src", "form-action", "base-uri"]) expect(directives.get(name), name).toEqual(["'none'"]);
    const worker = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src *"><script>window.mine=1</script></head>
      <body><div id=c></div><script>botling.onData(d=>c.textContent=d.lines.at(-1))</script></body></html>`;
    const srcdoc = cardDocument(worker, THEME);
    const doc = new DOMParser().parseFromString(srcdoc, "text/html");
    const head = [...doc.head.children];
    expect(head[0]!.getAttribute("charset")).toBe("utf-8");
    expect(head[1]!.getAttribute("http-equiv")).toBe("Content-Security-Policy");
    expect(head[1]!.getAttribute("content")).toBe(CARD_CSP);
    const scripts = [...doc.querySelectorAll("script")].map(node => node.textContent ?? "");
    expect(scripts[0]).toContain("window.botling=Object.freeze");
    expect(scripts.slice(1)).toEqual(["window.mine=1", "botling.onData(d=>c.textContent=d.lines.at(-1))"]);
    expect(srcdoc.indexOf(CARD_CSP)).toBeLessThan(srcdoc.indexOf("window.botling"));
    expect(doc.documentElement.dataset.theme).toBe("light");
    expect(doc.querySelector("style[data-botling]")!.textContent).toContain("--text:#111");
  });

  it("keeps a theme value from closing the style or the script", () => {
    const doc = cardDocument("", { mode: "dark", vars: { "--text": "red}</style><script>x()</script>", "bad name": "1" } });
    expect(doc).not.toContain("<script>x()");
    expect(doc).not.toContain("bad name");
    expect(doc).toContain('data-theme="dark"');
  });
});

describe("what a post carries", () => {
  it("the tail's last lines, its JSON, the app's progress, status and theme", () => {
    const tail = Array.from({ length: CARD_LINES + 100 }, (_, i) => `page ${i} cer=0.${i}`);
    const data = cardData(reading(tail), THEME);
    expect(data).toMatchObject({ type: "botling.live", version: 1, source: "ssh:h:/run.log", status: "ok", readAt: 1765760400000, theme: THEME });
    expect(data.lines).toHaveLength(CARD_LINES);
    expect(data.lines[0]).toBe("page 100 cer=0.100");
    expect(data.lines.at(-1)).toBe(`page ${CARD_LINES + 99} cer=0.${CARD_LINES + 99}`);
    expect(data.json).toBeNull();
    expect(data.progress).toEqual(reading().progress);
    expect(cardData(reading(["{\"loss\": [1, 0.5]}"]), THEME).json).toEqual({ loss: [1, 0.5] });
    // A pretty-printed JSON file longer than CARD_LINES is still read whole.
    const big = JSON.stringify({ history: Array.from({ length: 300 }, (_, step) => ({ step, loss: 1 / (step + 1) })) }, null, 2).split("\n");
    expect(big.length).toBeGreaterThan(CARD_LINES);
    expect((cardData(reading(big), THEME).json as { history: unknown[] }).history).toHaveLength(300);
    expect(cardData(reading([]), THEME).lines).toEqual([]);
    expect(cardData(reading(), THEME).lines).toEqual(["p2", "p3"]);
    expect(cardData(null, THEME)).toMatchObject({ source: null, status: "none", lines: [], json: null, progress: null, readAt: null });
    expect(cardData(reading(undefined, { status: "error", error: "ssh failed" }), THEME)).toMatchObject({ status: "error", error: "ssh failed" });
  });

  it("one post per source of the ticket, in order, each with its short name and the list of all; one \"none\" post with none", () => {
    const V2 = "ssh:h:~/runs/ocr-v2/train.log", V3 = "ssh:h:~/runs/ocr-v3/train.log";
    const posts = cardPosts([reading(["v2 a"], { source: V2 }), reading(["v3 a"], { source: V3, status: "approve" })], THEME);
    expect(posts.map(post => [post.source, post.label, post.lines, post.status])).toEqual([
      [V2, "ocr-v2/train.log", ["v2 a"], "ok"], [V3, "ocr-v3/train.log", ["v3 a"], "approve"],
    ]);
    for (const post of posts) expect(post.sources).toEqual([V2, V3]);
    expect(cardPosts([], THEME)).toEqual([cardData(null, THEME)]);
    expect(cardData(null, THEME)).toMatchObject({ source: null, label: null, sources: [] });
    expect(cardData(reading(["a"]), THEME)).toMatchObject({ label: "run.log", sources: ["ssh:h:/run.log"] });
  });

  it("JSON: the whole tail, else its last JSON line, else null", () => {
    expect(lastJson(['{"a":1}'])).toEqual({ a: 1 });
    expect(lastJson(["[1,", "2]"])).toEqual([1, 2]);
    expect(lastJson(["log", '{"step":1}', '{"step":2}', "not json"])).toEqual({ step: 2 });
    expect(lastJson(['{"step":1}', '{"step":2, broken'])).toEqual({ step: 1 });
    expect(lastJson(["plain"])).toBeNull();
    expect(lastJson([])).toBeNull();
  });

  it("the theme from the view's root: light only when it says so, with the app's variables", () => {
    const values: Record<string, string> = { "--text": " #eee ", "--line": "", "--unknown": "x" };
    vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: (name: string) => values[name] ?? "" }));
    expect(themeOf()).toEqual({ mode: "dark", vars: { "--text": "#eee" } });
    document.documentElement.dataset.theme = "light";
    expect(themeOf().mode).toBe("light");
    delete document.documentElement.dataset.theme;
  });
});

/** A message as the card's frame sends it (an opaque origin's "null"), or from somewhere else. */
function from(source: MessageEventSource | null, data: unknown, origin = "null") {
  window.dispatchEvent(new MessageEvent("message", { data, origin, source }));
}

describe("the card's messages", () => {
  function mounted(onFail = vi.fn()) {
    const card = liveCard("<p>x</p>", { theme: THEME, onFail });
    document.body.append(card.element);
    const child = card.element.contentWindow!;
    const posted = vi.spyOn(child, "postMessage").mockImplementation(() => {});
    return { card, child, posted, onFail };
  }

  it("ready posts the last reading (again after a reload); a push posts at once", () => {
    const { card, child, posted } = mounted();
    from(child, { type: "botling.card-ready" });
    expect(posted).not.toHaveBeenCalled();
    card.push([reading(["a", "b"])]);
    expect(posted).toHaveBeenCalledTimes(1);
    expect(posted.mock.calls[0]![0]).toMatchObject({ type: "botling.live", lines: ["a", "b"] });
    expect(posted.mock.calls[0]![1]).toBe("*");
    from(child, { type: "botling.card-ready" });
    expect(posted).toHaveBeenCalledTimes(2);
    card.repaint({ mode: "dark", vars: {} });
    expect(posted.mock.calls[2]![0]).toMatchObject({ theme: { mode: "dark" }, lines: ["a", "b"] });
    card.dispose();
  });

  it("posts each source of a push, and all of them again on ready and on a theme change", () => {
    const { card, child, posted } = mounted();
    card.push([reading(["a"], { source: "/r/v2.log" }), reading(["b"], { source: "/r/v3.log" })]);
    expect(posted.mock.calls.map(([post]) => [(post as { source: string }).source, (post as { lines: string[] }).lines])).toEqual([["/r/v2.log", ["a"]], ["/r/v3.log", ["b"]]]);
    from(child, { type: "botling.card-ready" });
    expect(posted).toHaveBeenCalledTimes(4);
    expect(posted.mock.calls.slice(2).map(([post]) => (post as { source: string }).source)).toEqual(["/r/v2.log", "/r/v3.log"]);
    card.repaint({ mode: "dark", vars: {} });
    expect(posted.mock.calls.slice(4).map(([post]) => [(post as { source: string }).source, (post as { theme: CardTheme }).theme.mode])).toEqual([["/r/v2.log", "dark"], ["/r/v3.log", "dark"]]);
    card.push([]);
    expect(posted.mock.calls.at(-1)![0]).toMatchObject({ source: null, status: "none", sources: [] });
    card.dispose();
  });

  it("takes its height, within bounds, only from its own frame", () => {
    const { card, child } = mounted();
    from(child, { type: "botling.card-height", height: 236.4 });
    expect(card.element.style.height).toBe("237px");
    from(child, { type: "botling.card-height", height: 99_999 });
    expect(card.element.style.height).toBe(CARD_MAX_HEIGHT + "px");
    from(child, { type: "botling.card-height", height: -5 });
    from(child, { type: "botling.card-height", height: "300" });
    expect(card.element.style.height).toBe(CARD_MAX_HEIGHT + "px");
    from(window, { type: "botling.card-height", height: 50 });
    from(child, { type: "botling.card-height", height: 50 }, "https://example.invalid");
    expect(card.element.style.height).toBe(CARD_MAX_HEIGHT + "px");
    card.dispose();
    from(child, { type: "botling.card-height", height: 50 });
    expect(card.element.style.height).toBe(CARD_MAX_HEIGHT + "px");
  });

  it("an uncaught error fails it once and stops the posts; another frame's error is ignored", () => {
    const { card, child, posted, onFail } = mounted();
    from(window, { type: "botling.card-error", message: "not mine" });
    expect(onFail).not.toHaveBeenCalled();
    from(child, { type: "botling.card-error", message: "x is not defined" });
    from(child, { type: "botling.card-error", message: "again" });
    expect(onFail).toHaveBeenCalledTimes(1);
    expect(onFail).toHaveBeenCalledWith("x is not defined");
    card.push([reading(["a"])]);
    expect(posted).not.toHaveBeenCalled();
    card.dispose();
  });
});

describe("the view's cards", () => {
  // The load's promise and its then: a few microtasks, no time.
  const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  const named = { path: ".bot/tickets/T-01/progress.html", at: "2026-12-15T01:00:00.000Z" };

  it("load once per naming, keep the same frame across pushes and draws, and load again when named again", async () => {
    const load = vi.fn(async () => ({ ...named, html: "<p>card</p>" }));
    const changed = vi.fn();
    const cards = new LiveCards(load, () => THEME, changed);
    expect(cards.element("T-01", named)).toBeNull();
    cards.push("T-01", [reading(["a"])]);
    await flush();
    expect(changed).toHaveBeenCalledTimes(1);
    const frame = cards.element("T-01", named)!;
    expect(frame.srcdoc).toContain("<p>card</p>");
    document.body.append(frame);
    const posted = vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => {});
    from(frame.contentWindow, { type: "botling.card-ready" });
    expect(posted.mock.calls[0]![0]).toMatchObject({ lines: ["a"] });
    cards.push("T-01", [reading(["a", "b"])]);
    expect(cards.element("T-01", named)).toBe(frame);
    expect(load).toHaveBeenCalledTimes(1);
    expect(posted.mock.calls.at(-1)![0]).toMatchObject({ lines: ["a", "b"] });
    expect(cards.element("T-01", { ...named, at: "2026-12-15T01:05:00.000Z" })).toBeNull();
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
    expect(cards.element("T-01", { ...named, at: "2026-12-15T01:05:00.000Z" })).not.toBe(frame);
    expect(cards.element("T-01", null)).toBeNull();
    cards.dispose();
  });

  it("draw the default for a card gone, unreadable or failing, until it is named again", async () => {
    const changed = vi.fn();
    let answer: Promise<{ path: string; at: string; html: string } | null> = Promise.resolve(null);
    const cards = new LiveCards(() => answer, () => THEME, changed);
    cards.element("T-01", named);
    await flush();
    expect(cards.element("T-01", named)).toBeNull();
    answer = Promise.reject(new Error("Ticket file exceeds the size limit."));
    cards.element("T-02", named);
    await flush();
    expect(cards.element("T-02", named)).toBeNull();
    answer = Promise.resolve({ ...named, html: "<p>x</p>" });
    cards.element("T-03", named);
    await flush();
    const frame = cards.element("T-03", named)!;
    document.body.append(frame);
    from(frame.contentWindow, { type: "botling.card-error", message: "boom" });
    expect(cards.element("T-03", named)).toBeNull();
    expect(changed).toHaveBeenCalledTimes(4);
    cards.keep(new Set(["T-03"]));
    cards.element("T-03", { ...named, at: "later" });
    await flush();
    expect(cards.element("T-03", { ...named, at: "later" })).not.toBeNull();
    cards.dispose();
  });

  it("a load that finishes after the card was named again or dropped is ignored", async () => {
    let finish: (value: { path: string; at: string; html: string }) => void = () => {};
    const changed = vi.fn();
    const cards = new LiveCards(() => new Promise(resolve => { finish = resolve; }), () => THEME, changed);
    cards.element("T-01", named);
    const first = finish;
    cards.element("T-01", null);
    first({ ...named, html: "<p>old</p>" });
    await flush();
    expect(changed).not.toHaveBeenCalled();
    expect(cards.element("T-01", null)).toBeNull();
  });
});

describe("the card's boot script", () => {
  // jsdom never runs a srcdoc's scripts: the boot script runs here with its page's globals given to it.
  function boot() {
    const listeners = new Map<string, (event: unknown) => void>();
    const parent = { postMessage: vi.fn() };
    const page = {} as { botling?: { onData(f: (d: unknown) => void): void; readonly data: unknown; readonly readings: unknown[] } };
    const root = document.createElement("html");
    const doc = { documentElement: root, body: null };
    const Observer = class { observe() {} };
    new Function("parent", "addEventListener", "document", "ResizeObserver", "window", CARD_BOOT)(
      parent, (name: string, listener: (event: unknown) => void) => listeners.set(name, listener), doc, Observer, page);
    const message = (source: unknown, data: unknown) => listeners.get("message")!({ source, data });
    return { parent, page, root, listeners, message };
  }
  const data = { type: "botling.live", lines: ["a"], theme: { mode: "light", vars: { "--text": "#111", "bad name": "x" } } };

  it("takes data only from the view that holds it, and only of its own type", () => {
    const { page, parent, root, message } = boot();
    const seen = vi.fn();
    page.botling!.onData(seen);
    expect(seen).not.toHaveBeenCalled();
    message({ postMessage() {} }, data);
    message(null, data);
    message(parent, { type: "other" });
    expect(seen).not.toHaveBeenCalled();
    expect(page.botling!.data).toBeNull();
    expect(root.dataset.theme).toBeUndefined();
    message(parent, data);
    expect(seen).toHaveBeenCalledWith(data);
    expect(page.botling!.data).toBe(data);
    expect(root.dataset.theme).toBe("light");
    expect(root.style.getPropertyValue("--text")).toBe("#111");
    expect(parent.postMessage).not.toHaveBeenCalled();
  });

  it("calls a late onData at once with the last data, and says when a handler throws", () => {
    const { page, parent, message, listeners } = boot();
    message(parent, data);
    const late = vi.fn();
    page.botling!.onData(late);
    expect(late).toHaveBeenCalledWith(data);
    page.botling!.onData(() => { throw new Error("bad card"); });
    expect(parent.postMessage).toHaveBeenLastCalledWith({ type: "botling.card-error", message: "bad card" }, "*");
    listeners.get("DOMContentLoaded")!({});
    expect(parent.postMessage).toHaveBeenLastCalledWith({ type: "botling.card-ready" }, "*");
  });

  it("keeps the latest post of each source watched now: a late onData gets each, and a source no longer listed is let go", () => {
    const { page, parent, message } = boot();
    const post = (source: string | null, sources: string[], line: string) => ({ ...data, source, sources, lines: [line] });
    const a = post("/a.log", ["/a.log", "/b.log"], "a1"), b = post("/b.log", ["/a.log", "/b.log"], "b1");
    message(parent, a);
    message(parent, b);
    const late = vi.fn();
    page.botling!.onData(late);
    expect(late.mock.calls.map(([d]) => d)).toEqual([a, b]);
    expect(page.botling!.readings).toEqual([a, b]);
    expect(page.botling!.data).toBe(b);
    // In the order of d.sources, whatever order the posts came in.
    const b2 = post("/b.log", ["/a.log", "/b.log"], "b2"), a2 = post("/a.log", ["/a.log", "/b.log"], "a2");
    message(parent, b2);
    message(parent, a2);
    expect(page.botling!.readings).toEqual([a2, b2]);
    const onlyB = post("/b.log", ["/b.log"], "b2");
    message(parent, onlyB);
    expect(page.botling!.readings).toEqual([onlyB]);
    // a comes back after b now, yet it is listed first.
    const a3 = post("/a.log", ["/a.log", "/b.log"], "a3");
    message(parent, a3);
    expect(page.botling!.readings).toEqual([a3, onlyB]);
    const none = post(null, [], "");
    message(parent, none);
    expect(page.botling!.readings).toEqual([none]);
  });
});

describe("the view's cards across draws and failures", () => {
  const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  const named = { path: ".bot/tickets/T-01/progress.html", at: "2026-12-15T01:00:00.000Z" };

  it("put the frame in the draw's holder and move it across a redraw with moveBefore, never a new frame", async () => {
    const cards = new LiveCards(async () => ({ ...named, html: "<p>card</p>" }), () => THEME, () => {});
    expect(cards.slot("T-01", named)).toBeNull();
    await flush();
    const dock = document.createElement("div"), box = document.createElement("div");
    document.body.append(dock, box);
    const first = cards.slot("T-01", named)!;
    expect(first.dataset.liveCard).toBe("T-01");
    box.append(first);
    cards.place(box);
    const frame = first.querySelector("iframe")!;
    expect(frame).toBe(cards.element("T-01", named));
    // The next draw: parked aside, the old holder gone, then moved into the new one; moveBefore keeps its page.
    const moved: Node[] = [];
    const proto = HTMLElement.prototype as HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void };
    proto.moveBefore = function (this: HTMLElement, node: Node, child: Node | null) { moved.push(node); this.insertBefore(node, child); };
    try {
      cards.park(dock);
      expect(frame.parentElement).toBe(dock);
      const next = cards.slot("T-01", named)!;
      box.replaceChildren(next);
      cards.place(box);
      expect(next.firstElementChild).toBe(frame);
      expect(moved).toEqual([frame, frame]);
    } finally { delete proto.moveBefore; }
    // Dropped (the ticket is no longer shown): the frame leaves the page.
    cards.keep(new Set());
    expect(frame.isConnected).toBe(false);
  });

  it("load a failed card again on the next good reading, at most CARD_RETRIES times, then wait for a new --card", async () => {
    const changed = vi.fn();
    const load = vi.fn(async () => ({ ...named, html: "<p>card</p>" }));
    const cards = new LiveCards(load, () => THEME, changed);
    cards.element("T-01", named);
    await flush();
    const fail = () => {
      const frame = cards.element("T-01", named)!;
      document.body.append(frame);
      from(frame.contentWindow, { type: "botling.card-error", message: "half written" });
      expect(frame.isConnected).toBe(false);
      expect(cards.element("T-01", named)).toBeNull();
    };
    fail();
    // A failed read or one waiting for approval does not load it again; a good one does, and the card is back.
    cards.push("T-01", [reading(["a"], { status: "error", error: "ssh" })]);
    await flush();
    expect(load).toHaveBeenCalledTimes(1);
    for (let i = 1; i <= CARD_RETRIES; i++) {
      cards.push("T-01", [reading(["a", String(i)])]);
      await flush();
      expect(load).toHaveBeenCalledTimes(1 + i);
      fail();
    }
    cards.push("T-01", [reading(["b"])]);
    await flush();
    expect(load).toHaveBeenCalledTimes(1 + CARD_RETRIES);
    expect(cards.element("T-01", named)).toBeNull();
    cards.element("T-01", { ...named, at: "later" });
    await flush();
    expect(load).toHaveBeenCalledTimes(2 + CARD_RETRIES);
    expect(cards.element("T-01", { ...named, at: "later" })).not.toBeNull();
    cards.dispose();
  });
});
