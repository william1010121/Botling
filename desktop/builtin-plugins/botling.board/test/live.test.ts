// @vitest-environment jsdom
/// <reference types="node" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { componentElement, componentPage, keepFrames, refreshDueCards } from "../../../../Web/src/components";
import { messageElement } from "../../../../Web/src/messages";
import { FloatLayer } from "../src/float";
import { PinArea } from "../src/pins";
import { page, sendPinAction, setChat } from "../src/kit";
import { installBoard, pageCss, sent } from "./support";
import type { ComponentInfo, DisplayView, MessageView } from "../../../../Web/src/types";
import type { PinView, BoardState } from "../src/types";

// Live components: ccb.onData (new data without reloading the frame), ccb.load(), and a card
// whose command runs again every few seconds while it is on screen.

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

const components: Record<string, ComponentInfo> = {
  cpu: { template: "<pre></pre>", version: 1, working: false, updated: false, hasPrevious: false },
};

function message(displays: DisplayView[]): MessageView {
  return {
    id: "m1", role: "bot", text: "", stamp: null, avatar: null,
    choices: null, chosen: null, answer: null, open: false, displays,
    attachments: null, replyTo: null, replyPreview: null, openable: false,
  };
}

const card = (overrides: Partial<DisplayView> = {}): DisplayView => ({
  name: "cpu", data: `{"cpu":10}`, command: "top -l 1", folder: "/p", status: "done", ranAt: "10:42", every: 2, ...overrides,
});

/** Runs a component page's ccb script against a fake window, with what it posts and hears. */
function run(page: string) {
  const script = page.slice(page.indexOf("<script>") + 8, page.indexOf("</script>"));
  const posted: unknown[] = [];
  const listeners: ((event: { data: unknown; source: unknown }) => void)[] = [];
  const parent = { postMessage: (data: unknown) => posted.push(data) };
  const frame = {
    addEventListener(type: string, listener: (event: { data: unknown; source: unknown }) => void) {
      if (type === "message") listeners.push(listener);
    },
  } as unknown as { ccb: { data: unknown; load: () => Promise<unknown>; onData: (fn: (data: unknown) => void) => () => void } };
  new Function("window", "parent", script)(frame, parent);
  const hear = (data: unknown) => listeners.forEach((listener) => listener({ data, source: parent }));
  return { ccb: frame.ccb, posted, hear };
}

/**
 * Holds the page's animation frames until `paint()`, so a frame drawing new data behind the shown
 * one takes its place exactly when the test says it has loaded and painted, never by the clock.
 */
function holdPaints(): { paint: () => void } {
  const queue: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => queue.push(callback));
  return { paint: () => { while (queue.length) queue.shift()!(0); } };
}

const say = (frame: HTMLIFrameElement, data: unknown) => window.dispatchEvent(new MessageEvent("message", { data, source: frame.contentWindow }));

beforeEach(() => {
  installBoard();
  sent.length = 0;
  document.body.innerHTML = "";
});
afterEach(() => vi.unstubAllGlobals());



describe("a pinned panel and a floating card that do not take live data", () => {
  const pin = (data: string, extra: Partial<PinView> = {}): PinView => ({ id: "P1", name: "cpu", headline: "", chip: { text: "", tone: "neutral" }, size: "2x2", refresh: "manual", minutes: 15, display: card({ data, every: null }), ...extra });
  const state = (data: string, extra: Partial<BoardState> = {}) => ({ botID: "b", botName: "B", messages: [], working: false, avatar: "", placeholder: "", replyingTo: null, pendingFiles: [], components, pins: [pin(data)], pinChoices: [], ...extra }) as BoardState;
  /** Counts every srcdoc `frame` is given from here on. */
  function watch(frame: HTMLIFrameElement): { count: number } {
    const counter = { count: 0 };
    const descriptor = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "srcdoc")!;
    Object.defineProperty(frame, "srcdoc", {
      configurable: true,
      get() { return descriptor.get!.call(this); },
      set(value: string) { counter.count++; descriptor.set!.call(this, value); },
    });
    return counter;
  }
  /** After new data: the shown frame is the same, never given a page again, still in the page. */
  function staysUntilDrawn(holder: () => HTMLElement, frame: HTMLIFrameElement, count: { count: number }, paints: { paint: () => void }) {
    expect(frame.isConnected).toBe(true);
    expect(holder().contains(frame)).toBe(true);
    expect(count.count).toBe(0);
    const next = holder().querySelector<HTMLIFrameElement>(".component-frame.incoming")!;
    expect(next.srcdoc).toContain(`{"cpu":2}`);
    next.dispatchEvent(new Event("load"));
    paints.paint();
    expect(frame.isConnected).toBe(true);
    say(next, { ccb: "ready", height: 90 });
    expect(frame.isConnected).toBe(true);
    paints.paint();
    expect([...holder().querySelectorAll(".component-frame")]).toEqual([next]);
  }

  beforeEach(() => {
    document.body.innerHTML = `<main id="scroller"></main><div id="pin-area"></div><div id="composer-slot"></div>`;
  });

  it("an opened pin keeps its drawing until the new data is drawn", () => {
    const paints = holdPaints();
    const area = new PinArea(document.getElementById("pin-area")!);
    area.update(state(`{"cpu":1}`));
    document.querySelector<HTMLElement>(".pin-chip:not(.add)")!.click();
    const sheet = () => document.querySelector<HTMLElement>(".pin-sheet")!;
    const frame = sheet().querySelector<HTMLIFrameElement>(".component-frame")!;
    const count = watch(frame);
    area.update(state(`{"cpu":2}`));
    staysUntilDrawn(sheet, frame, count, paints);
  });

  it("a floating card keeps its drawing until the new data is drawn", () => {
    const paints = holdPaints();
    const layer = new FloatLayer(document.body);
    const floating = (data: string) => ({ floating: [{ botID: "b", botName: "B", pin: pin(data, { float: { corner: "topRight", width: 280, height: 160, collapsed: false }, floatMenu: "stop" }) }] });
    layer.update(state(`{"cpu":1}`, floating(`{"cpu":1}`)));
    const body = () => document.querySelector<HTMLElement>(".float-card")!;
    const frame = body().querySelector<HTMLIFrameElement>(".component-frame")!;
    const count = watch(frame);
    layer.update(state(`{"cpu":2}`, floating(`{"cpu":2}`)));
    staysUntilDrawn(body, frame, count, paints);
  });
});

describe("a pinned panel and a floating card given a new page or a failed run", () => {
  const pin = (data: string, extra: Partial<PinView> = {}): PinView => ({ id: "P1", name: "cpu", headline: "", chip: { text: "", tone: "neutral" }, size: "2x2", refresh: "manual", minutes: 15, display: card({ data, every: null }), ...extra });
  const state = (pins: PinView[], extra: Partial<BoardState> = {}) => ({ botID: "b", botName: "B", messages: [], working: false, avatar: "", placeholder: "", replyingTo: null, pendingFiles: [], components, pins, pinChoices: [], ...extra }) as BoardState;
  const v2: Record<string, ComponentInfo> = { cpu: { template: "<pre>v2</pre>", version: 2, working: false, updated: false, hasPrevious: false } };
  const framesIn = (holder: HTMLElement) => [...holder.querySelectorAll<HTMLIFrameElement>(".component-frame")];
  const floating = (shown: PinView): Partial<BoardState> => ({ floating: [{ botID: "b", botName: "B", pin: { ...shown, float: { corner: "topRight", width: 280, height: 160, collapsed: false }, floatMenu: "stop" } }] });

  beforeEach(() => {
    document.body.innerHTML = `<main id="scroller"></main><div id="pin-area"></div><div id="composer-slot"></div>`;
  });

  it("an opened pin whose template changes keeps its drawing, as tall, until the new page is ready; a failed run keeps it too", () => {
    const paints = holdPaints();
    const area = new PinArea(document.getElementById("pin-area")!);
    area.update(state([pin(`{"cpu":1}`)]));
    document.querySelector<HTMLElement>(".pin-chip:not(.add)")!.click();
    const sheet = () => document.querySelector<HTMLElement>(".pin-sheet")!;
    const [frame] = framesIn(sheet());
    say(frame, { ccb: "size", height: 150 });
    // A failed run: the same drawing, the notice over its corner (a pinned card has no bar), no collapse to an error box.
    area.update(state([pin(`{"cpu":1}`, { display: card({ data: `{"cpu":1}`, every: null, status: "failed", error: "boom" }) })]));
    expect(framesIn(sheet())).toEqual([frame]);
    expect(sheet().querySelector(".command-error")).toBeNull();
    expect(sheet().querySelector<HTMLElement>(".command-stale")?.title).toBe("boom");
    // Another template: behind the shown frame, which keeps its height; not shown by a bare load or a size.
    area.update(state([pin(`{"cpu":1}`)], { components: v2 }));
    const next = sheet().querySelector<HTMLIFrameElement>(".component-frame.incoming")!;
    expect(framesIn(sheet())).toEqual([frame, next]);
    expect(sheet().querySelector(".command-stale")).toBeNull();
    next.dispatchEvent(new Event("load"));
    say(next, { ccb: "size", height: 60 });
    paints.paint();
    expect(framesIn(sheet())).toEqual([frame, next]);
    expect(frame.style.height).toBe("150px");
    say(next, { ccb: "ready", height: 60 });
    paints.paint();
    expect(framesIn(sheet())).toEqual([next]);
    expect(next.style.height).toBe("60px");
  });

  it("shows a cached shown pin through idle and running, issues one refresh, then clears the notice", () => {
    const area = new PinArea(document.getElementById("pin-area")!);
    const render = (status: "idle" | "running" | "done", ranAt = "10:42") => area.update(state([
      pin('{"cpu":10}', { id: "cached", refresh: "shown", display: card({ status, every: null, ranAt }) }),
    ]));
    render("idle");
    document.querySelector<HTMLElement>(".pin-chip:not(.add)")!.click();
    const sheet = document.querySelector<HTMLElement>(".pin-sheet")!;
    const [frame] = framesIn(sheet);
    expect(frame?.srcdoc).toContain('{"cpu":10}');
    expect(sheet.querySelector(".command-waiting")).toBeNull();
    expect(sheet.querySelector(".command-updating")?.textContent).toMatch(/更新中|Updating/);
    const notice = sheet.querySelector(".command-updating");
    render("idle", "10:43"); // A real body redraw before the command result arrives.
    expect(sheet.querySelector(".command-updating")).not.toBe(notice);
    expect(sent.filter(action => action.type === "pinCommand")).toHaveLength(1);
    render("running");
    expect(framesIn(sheet)).toEqual([frame]);
    expect(sheet.querySelector(".command-updating")).not.toBeNull();
    render("done");
    expect(sheet.querySelector(".command-updating")).toBeNull();
    expect(sent.filter(action => action.type === "pinCommand")).toHaveLength(1);
  });

  it("reports command acceptance only after approval and a successful host reply", async () => {
    setChat("b", [{ id: "approval", name: "cpu" }]);
    const action = { type: "pinCommand" as const, id: "approval", command: "top -l 1", folder: "/p" };
    const ask = { accepted: false, needsApproval: { command: action.command, folder: action.folder } };
    const call = vi.spyOn(page(), "call").mockResolvedValue(ask);
    const approve = vi.spyOn(page(), "requestApproval").mockResolvedValue(false);
    await expect(sendPinAction({ ...action, live: true })).resolves.toBe(false);
    expect(approve).not.toHaveBeenCalled();
    await expect(sendPinAction(action)).resolves.toBe(false);
    expect(call).toHaveBeenCalledTimes(2);
    approve.mockResolvedValue(true);
    call.mockResolvedValueOnce(ask).mockResolvedValueOnce({ accepted: true });
    await expect(sendPinAction(action)).resolves.toBe(true);
    expect(call).toHaveBeenCalledTimes(4);
    call.mockResolvedValueOnce(ask).mockRejectedValueOnce(new Error("down"));
    await expect(sendPinAction(action)).resolves.toBe(false);
    call.mockResolvedValueOnce({ accepted: true });
    await expect(sendPinAction(action)).resolves.toBe(true);
    call.mockResolvedValueOnce({ accepted: false });
    await expect(sendPinAction(action)).resolves.toBe(false);
    call.mockRestore();
    approve.mockRestore();
  });

  it.each([true, false])("ends the wait when the host refuses the initial command (cache: %s)", async (cached) => {
    const area = new PinArea(document.getElementById("pin-area")!);
    const data = cached ? '{"cpu":10}' : "null";
    const render = (status: "idle" | "done", ranAt: string) => area.update(state([
      pin(data, { id: `refused-${cached}`, refresh: "shown", display: card({ status, every: null, data, ranAt }) }),
    ]));
    const call = vi.spyOn(page(), "call").mockImplementation(async (_method, params) => {
      if ((params as { action?: { type: string } })?.action?.type === "pinCommand") throw new Error("private failure");
      return null;
    });
    render("idle", "10:42");
    document.querySelector<HTMLElement>(".pin-chip:not(.add)")!.click();
    const sheet = document.querySelector<HTMLElement>(".pin-sheet")!;
    const [frame] = framesIn(sheet);
    render("idle", "10:43");
    // jsdom 27 caches a negative class selector match on a node whose class later changes.
    // Wait for the live card's status, then inspect its children directly (as in Web/test/live.test.ts).
    const command = sheet.querySelector<HTMLElement>(".command-card")!;
    expect(command.dataset.status).toBe("idle");
    await vi.waitFor(() => expect(command.dataset.status).toBe("failed"));
    expect(sheet.contains(command)).toBe(true);
    const children = [...command.children];
    const failed = children.find(child => child.classList.contains(cached ? "command-stale" : "command-error"));
    expect(failed?.getAttribute("role")).toBe("alert");
    expect(failed?.textContent).toMatch(/失敗|failed/i);
    expect(sheet.textContent).not.toContain("private");
    expect(children.some(child => child.classList.contains("command-updating") || child.classList.contains("command-waiting"))).toBe(false);
    if (cached) {
      expect(frame.srcdoc).toContain(data);
      expect(framesIn(sheet)).toEqual([frame]);
    }
    expect(call.mock.calls.filter(([, params]) => (params as { action?: { type: string } })?.action?.type === "pinCommand")).toHaveLength(1);
    render("done", "10:44");
    expect(sheet.contains(failed!)).toBe(false);
    expect(sheet.querySelector<HTMLElement>(".command-card")?.dataset.status).toBe("done");
    call.mockRestore();
  });

  it("an opened pin that waits for its first result is as tall as it last was", () => {
    const area = new PinArea(document.getElementById("pin-area")!);
    area.update(state([pin(`{"cpu":1}`)]));
    document.querySelector<HTMLElement>(".pin-chip:not(.add)")!.click();
    const sheet = () => document.querySelector<HTMLElement>(".pin-sheet")!;
    const [frame] = framesIn(sheet());
    say(frame, { ccb: "size", height: 1268 });
    area.update(state([pin("null", { display: card({ data: "null", every: null, status: "running" }) })]));
    const waiting = sheet().querySelector<HTMLElement>(".command-waiting")!;
    expect(waiting.style.minHeight).toBe("1268px");
    const style = document.createElement("style");
    style.textContent = pageCss();
    document.head.append(style);
    try {
      expect(getComputedStyle(waiting).alignItems).toBe("flex-start");
      expect(waiting.textContent).toBeTruthy();
    } finally { style.remove(); }
  });

  it("a floating card whose template changes keeps its drawing until the new page is ready", () => {
    const paints = holdPaints();
    const layer = new FloatLayer(document.body);
    layer.update(state([], floating(pin(`{"cpu":1}`))));
    const body = () => document.querySelector<HTMLElement>(".float-card")!;
    const [frame] = framesIn(body());
    say(frame, { ccb: "size", height: 90 });
    layer.update(state([], { ...floating(pin(`{"cpu":1}`)), components: v2 }));
    const next = body().querySelector<HTMLIFrameElement>(".component-frame.incoming")!;
    expect(framesIn(body())).toEqual([frame, next]);
    next.dispatchEvent(new Event("load"));
    paints.paint();
    expect(frame.isConnected).toBe(true);
    say(next, { ccb: "ready", height: 70 });
    paints.paint();
    expect(framesIn(body())).toEqual([next]);
  });
});

describe("a card that refreshes by itself", () => {
  let hidden = false;
  beforeEach(() => {
    hidden = false;
    // No live card left from before: its timer (a real one) stops.
    refreshDueCards();
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => (hidden ? "hidden" : "visible"));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** A chat with a card in it, on screen unless `top` puts it below the window. */
  function draw(display: DisplayView, top = 10): HTMLElement {
    const row = messageElement(message([display]), components);
    document.body.append(row);
    const cardElement = row.querySelector<HTMLElement>(".command-card")!;
    cardElement.getBoundingClientRect = () => ({ top, bottom: top + 100, left: 0, right: 300, width: 300, height: 100, x: 0, y: top, toJSON() {} }) as DOMRect;
    return row;
  }

  const runs = () => sent.filter((action) => action.type === "componentCommand");

  it("an opened pin's card too", () => {
    document.body.innerHTML = `<main id="scroller"></main><div id="pin-area"></div><div id="composer-slot"></div>`;
    const area = new PinArea(document.getElementById("pin-area")!);
    const pin: PinView = { id: "P1", name: "cpu", headline: "", chip: { text: "", tone: "neutral" }, size: "2x2", refresh: "manual", minutes: 15, display: card() };
    area.update({ botID: "b", botName: "B", messages: [], working: false, avatar: "", placeholder: "", replyingTo: null, pendingFiles: [], components, pins: [pin], pinChoices: [] } as BoardState);
    document.querySelector<HTMLElement>(".pin-chip:not(.add)")!.click();
    const sheet = document.querySelector<HTMLElement>(".pin-sheet .command-card")!;
    sheet.getBoundingClientRect = () => ({ top: 10, bottom: 110, left: 0, right: 300, width: 300, height: 100, x: 0, y: 10, toJSON() {} }) as DOMRect;
    sent.length = 0;
    vi.advanceTimersByTime(2500);
    expect(sent).toContainEqual({ type: "pinCommand", id: "P1", command: "top -l 1", folder: "/p", force: true, live: true });
  });
});
