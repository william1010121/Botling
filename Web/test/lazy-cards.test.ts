import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sent } from "../src/bridge";
import { frameBuilt } from "../src/components";
import type { ChatState, ComponentInfo, DisplayView, MessageView } from "../src/types";

// Lazy frames inside a reply (`displays`) and inside a command card: each must be built once it comes near
// the visible chat, however many times the line was drawn again before.

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

class FakeObserver {
  static all: FakeObserver[] = [];
  readonly watched = new Set<Element>();
  readonly options: IntersectionObserverInit | undefined;
  constructor(private readonly callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.options = options;
    FakeObserver.all.push(this);
  }
  observe(element: Element) { this.watched.add(element); }
  unobserve(element: Element) { this.watched.delete(element); }
  disconnect() { this.watched.clear(); }
  near(...elements: Element[]) {
    const entries = elements.filter((element) => this.watched.has(element))
      .map((target) => ({ target, isIntersecting: true }) as unknown as IntersectionObserverEntry);
    this.callback(entries, this as unknown as IntersectionObserver);
  }
}
globalThis.IntersectionObserver = FakeObserver as unknown as typeof IntersectionObserver;
const watcher = () => FakeObserver.all.find((observer) => observer.options?.rootMargin)!;

const info = (template: string): ComponentInfo => ({ template, version: 0, working: false, updated: false, hasPrevious: false });
const components: Record<string, ComponentInfo> = { "inline-chart": info("<p>chart</p>"), card: info("<p>card</p>"), choices: info("<p>choices</p>") };

function message(id: string, overrides: Partial<MessageView> = {}): MessageView {
  return {
    id, role: "bot", text: "", stamp: null, avatar: null,
    choices: null, chosen: null, answer: null, open: false, display: null,
    attachments: null, replyTo: null, replyPreview: null, openable: false,
    ...overrides,
  };
}

const chart = (data: string): DisplayView => ({ name: "inline-chart", data, at: null });
const pair = (a = `{"a":1}`, b = `{"b":2}`): DisplayView[] => [chart(a), chart(b)];

function state(messages: MessageView[], overrides: Partial<ChatState> = {}): ChatState {
  return {
    botID: "b1", botName: "Bot", messages, working: false, avatar: "", placeholder: "",
    replyingTo: null, pendingFiles: [], components, ...overrides,
  };
}

const frames = () => [...document.querySelectorAll<HTMLIFrameElement>("#messages iframe.component-frame")];

beforeAll(async () => {
  document.body.innerHTML = `<main id="scroller"><div id="messages"></div></main><div id="composer-slot"></div>`;
  await import("../src/main");
});

beforeEach(() => {
  sent.length = 0;
});

describe("frames in reply displays", () => {
  it("are watched and built once near", () => {
    window.ccb.setState(state([message("w1", { displays: pair() })], { botID: "wc1" }));
    const all = frames();
    expect(all).toHaveLength(2);
    expect(all.every((frame) => watcher().watched.has(frame))).toBe(true);
    watcher().near(...all);
    expect(all.every((frame) => frameBuilt(frame) && !!frame.srcdoc)).toBe(true);
  });

  it("stay watched when the line is drawn again with the same displays", () => {
    window.ccb.setState(state([message("w2", { displays: pair() })], { botID: "wc2" }));
    const before = frames();
    window.ccb.setState(state([message("w2", { displays: pair(), text: "x" })], { botID: "wc2" }));
    window.ccb.setState(state([message("w2", { displays: pair(), text: "xy" })], { botID: "wc2", working: true }));
    const after = frames();
    expect(after).toHaveLength(2);
    expect(after.every((frame) => frame.isConnected)).toBe(true);
    expect(after.every((frame) => watcher().watched.has(frame))).toBe(true);
    watcher().near(...after);
    expect(after.every((frame) => frameBuilt(frame) && !!frame.srcdoc)).toBe(true);
    expect(before.length).toBe(2);
  });

  it("one built, one waiting: a redraw keeps both working", () => {
    window.ccb.setState(state([message("w3", { displays: pair() })], { botID: "wc3" }));
    const [first, second] = frames();
    watcher().near(first);
    window.ccb.setState(state([message("w3", { displays: pair(), text: "updated" })], { botID: "wc3" }));
    const [a, b] = frames();
    expect(frames()).toHaveLength(2);
    expect(frameBuilt(a)).toBe(true);
    expect(watcher().watched.has(b)).toBe(true);
    watcher().near(b);
    expect(frameBuilt(b)).toBe(true);
    expect(a).toBe(first);
    expect(b).toBe(second);
  });

  it("a waiting frame whose data changed while a sibling was kept is built", () => {
    window.ccb.setState(state([message("w4", { displays: pair() })], { botID: "wc4" }));
    window.ccb.setState(state([message("w4", { displays: pair(`{"a":1}`, `{"b":3}`) })], { botID: "wc4" }));
    const all = frames();
    expect(all).toHaveLength(2);
    expect(all.every((frame) => watcher().watched.has(frame))).toBe(true);
    watcher().near(...all);
    expect(all.every((frame) => frameBuilt(frame))).toBe(true);
    expect(all[1].srcdoc).toContain(`{"b":3}`);
  });
});

describe("a line with a question and displays", () => {
  const choices = [{ label: "Yes", detail: null, recommended: true }, { label: "No", detail: null, recommended: false }];
  const line = (displays: DisplayView[], extra: Partial<MessageView> = {}) => message("q1", { choices, chosen: null, open: true, text: "hello", displays, ...extra });

  it("builds the display frames after the components library changed while the question's frame was kept", () => {
    window.ccb.setState(state([line(pair())], { botID: "qc1" }));
    expect(frames()).toHaveLength(3);
    // The question's frame is built (near); the display's two are not.
    const q = frames().find((frame) => frame.getAttribute("aria-label") === "choices")!;
    watcher().near(q);
    // The library changed (Maintainer made the chart again): every component line is drawn again.
    const next = { ...components, "inline-chart": { ...components["inline-chart"], version: 1 } };
    window.ccb.setState(state([line(pair())], { botID: "qc1", components: next }));
    const all = frames();
    expect(all).toHaveLength(3);
    const pending = all.filter((frame) => !frameBuilt(frame));
    expect(pending).toHaveLength(2);
    expect(pending.every((frame) => watcher().watched.has(frame))).toBe(true);
    watcher().near(...pending);
    expect(all.every((frame) => frameBuilt(frame))).toBe(true);
  });

  it("builds the display frames after their data changed while the question's frame was built", () => {
    window.ccb.setState(state([line(pair())], { botID: "qc2" }));
    const q = frames().find((frame) => frame.getAttribute("aria-label") === "choices")!;
    watcher().near(q);
    window.ccb.setState(state([line(pair(`{"a":9}`, `{"b":2}`))], { botID: "qc2" }));
    const pending = frames().filter((frame) => !frameBuilt(frame));
    expect(pending).toHaveLength(2);
    expect(pending.every((frame) => watcher().watched.has(frame))).toBe(true);
  });
});

describe("frames in a command card", () => {
  const done = (data: string, extra: Partial<DisplayView> = {}): DisplayView => ({ name: "inline-chart", data, at: null, command: "node board.mjs", folder: "/p", status: "done", ranAt: "10:00", ...extra });

  it("is built once near, also after the card ran (idle, then done)", () => {
    const idle: DisplayView = { name: "inline-chart", data: "null", at: null, command: "node board.mjs", folder: "/p", status: "idle" };
    window.ccb.setState(state([message("k1", { displays: [idle] })], { botID: "cc1" }));
    watcher().near(document.querySelector(".command-waiting")!);
    window.ccb.setState(state([message("k1", { displays: [done(`{"a":1}`)] })], { botID: "cc1" }));
    const [frame] = frames();
    expect(frames()).toHaveLength(1);
    expect(watcher().watched.has(frame)).toBe(true);
    watcher().near(frame);
    expect(frameBuilt(frame)).toBe(true);
  });

  it("is built once near after a refresh (running with data, then done with new data)", () => {
    window.ccb.setState(state([message("k2", { displays: [done(`{"a":1}`)] })], { botID: "cc2" }));
    const [first] = frames();
    watcher().near(first);
    window.ccb.setState(state([message("k2", { displays: [done(`{"a":1}`, { status: "running" })] })], { botID: "cc2" }));
    window.ccb.setState(state([message("k2", { displays: [done(`{"a":2}`)] })], { botID: "cc2" }));
    const all = frames();
    expect(all.some((frame) => !frameBuilt(frame) && !watcher().watched.has(frame))).toBe(false);
  });
});
