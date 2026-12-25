// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { keepFrames } from "../../../Web/src/component-frames";
import { sent } from "../../../Web/src/bridge";
import { htmlRenderCard, setHtmlRenderCard } from "../../../Web/src/html-render-card";
import { inlineVisualKeys } from "../../../Web/src/inline-visual-frame";
import { botBody } from "../../../Web/src/message-body";
import type { ComponentInfo, MessageView } from "../../../Web/src/types";
import { HTML_RENDER_COMPONENT, HTML_RENDER_INFO } from "../../src/contract/html-render";
import { TransientRead } from "../../../Web/src/transient-read";

const ref = { id: "1".repeat(64), title: "Sales" };
const info: ComponentInfo = { ...HTML_RENDER_INFO, sizes: ["4x2"], working: false, hasPrevious: false };

afterEach(() => {
  document.body.replaceChildren();
  sent.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function mount(messageId = "reply", botId = "bot", parent: HTMLElement = document.body) {
  const card = htmlRenderCard(botId, messageId, ref);
  parent.append(card);
  return card;
}

function size(card: HTMLElement, height: number): HTMLIFrameElement {
  const frame = card.querySelector("iframe")!;
  window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, data: { ccb: "size", height } }));
  return frame;
}

it("keeps the reply below the chart in place while the loading card resizes", async () => {
  setHtmlRenderCard(HTML_RENDER_COMPONENT, info, async () => "PCFkb2N0eXBlIGh0bWw+");
  const scroller = document.createElement("div");
  scroller.id = "scroller";
  document.body.append(scroller);
  vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 600));
  for (const expectedDelta of [102, 0]) {
    const card = mount("anchored-reply", "bot", scroller);
    await Promise.resolve();
    scroller.scrollTop = 1000;
    const frame = card.querySelector("iframe")!;
    // 60 px of the reserved card is above the viewport, while the frame itself is still zero-height.
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(new DOMRect(0, -60, 600, 0));
    vi.spyOn(card, "getBoundingClientRect").mockImplementation(() => {
      const height = card.hasAttribute("aria-busy") ? parseFloat(card.style.minHeight) : parseFloat(frame.style.height);
      const top = -60 - (scroller.scrollTop - 1000);
      return new DOMRect(0, top, 600, height);
    });
    // A delayed plot first reports its title. The placeholder keeps its initial or cached height.
    size(card, 20);
    expect(card.getBoundingClientRect().height).toBe(expectedDelta > 0 ? 200 : 302);
    expect(card.hasAttribute("aria-busy")).toBe(true);
    expect(scroller.scrollTop).toBe(1000);
    size(card, 302);
    expect(card.hasAttribute("aria-busy")).toBe(false);
    expect(card.style.minHeight).toBe("");
    expect(card.querySelector(".md-plot-skeleton")).toBeNull();
    expect(scroller.scrollTop).toBe(1000 + expectedDelta);

    // An interactive resize of the visible chart must not push its controls out of view.
    size(card, 420);
    expect(scroller.scrollTop).toBe(1000 + expectedDelta);

    // Once the card is entirely above the viewport, preserve the reply below it again.
    vi.mocked(card.getBoundingClientRect).mockImplementation(() =>
      new DOMRect(0, -481, 600, parseFloat(frame.style.height)));
    size(card, 480);
    expect(scroller.scrollTop).toBe(1060 + expectedDelta);
    size(card, 302); // Restore the measured height before the next mount tests the cache.
    card.remove();
  }
});

it("releases the reservation for a genuinely short attachment when its settle window ends", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  setHtmlRenderCard(HTML_RENDER_COMPONENT, info, async () => "PCFkb2N0eXBlIGh0bWw+");
  const card = mount("short-attachment");
  await Promise.resolve();
  size(card, 48);
  expect(card.style.minHeight).toBe("200px");
  size(card, 80);
  await vi.advanceTimersByTimeAsync(250);
  expect(card.style.minHeight).toBe("");
  expect(card.hasAttribute("aria-busy")).toBe(false);
  expect(card.querySelector("iframe")?.style.height).toBe("80px");
  expect(mount("short-attachment").style.minHeight).toBe("80px");
});

it("includes the inline attachment frame in the problem report screenshot", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} });
  setHtmlRenderCard(HTML_RENDER_COMPONENT, info, async () => "PCFkb2N0eXBlIGh0bWw+");
  const card = mount();
  await Promise.resolve();
  const frame = size(card, 287);
  vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 34, 420, 287));
  card.querySelector<HTMLButtonElement>(".md-plot-actions .flag")!.click();

  const report = document.querySelector(".report")!;
  expect(report.querySelector<HTMLInputElement>(".report-shot input")?.checked).toBe(true);
  const field = report.querySelector("textarea")!;
  field.value = "Chart labels overlap";
  field.dispatchEvent(new Event("input"));
  report.querySelector<HTMLButtonElement>(".send")!.click();
  await new Promise<void>(done => requestAnimationFrame(() => done()));
  expect(sent).toContainEqual(expect.objectContaining({ type: "componentReport", rect: { x: 12, y: 34, width: 420, height: 287 } }));
});

it("keeps the measured height on remount, with a skeleton only until a document was read", async () => {
  const read = async () => "PCFkb2N0eXBlIGh0bWw+";
  setHtmlRenderCard(HTML_RENDER_COMPONENT, info, read);
  const first = mount();
  expect(first.querySelector(".md-plot-skeleton")).not.toBeNull();
  await Promise.resolve();
  size(first, 287);
  await Promise.resolve();
  expect(first.querySelector(".md-plot-skeleton")).toBeNull();
  first.remove();
  const redraw = mount();
  expect(redraw.style.minHeight).toBe("287px");
  // Its document is kept: the reservation holds the place, with no skeleton.
  expect(redraw.querySelector(".md-plot-skeleton")).toBeNull();
  expect(mount("another-reply").style.minHeight).not.toBe("287px");
  expect(mount("reply", "another-bot").style.minHeight).not.toBe("287px");
});

it("adds an icon toolbar in the host and closes the enlarged document on Escape", async () => {
  setHtmlRenderCard(HTML_RENDER_COMPONENT, info, async () => "PCFkb2N0eXBlIGh0bWw+");
  const card = mount();
  await Promise.resolve();
  const frame = size(card, 287);
  await Promise.resolve();

  const hover = (on: boolean) => {
    window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, data: { ccb: "hover", on } }));
  };
  hover(true);
  expect(card.classList.contains("hovered")).toBe(true);
  hover(false);
  expect(card.classList.contains("hovered")).toBe(false);
  const button = card.querySelector<HTMLButtonElement>(":scope > .md-plot-actions button:not(.chart-copy-id)")!;
  expect(button.querySelector("svg")).not.toBeNull();
  expect(button.title).toBe(button.getAttribute("aria-label"));

  // jsdom has a dialog element but no native top-layer or Escape-to-cancel implementation.
  const dialog = HTMLDialogElement.prototype;
  Object.defineProperties(dialog, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event("close")); } },
  });
  try {
    button.click();
    const opened = document.querySelector("dialog[open]")!;
    expect(opened.getAttribute("aria-label")).toBe(ref.title);
    expect(opened.querySelector("iframe")?.getAttribute("sandbox")).toBe("allow-scripts");
    const sendEscape = (source: Window | null) => {
      window.dispatchEvent(new MessageEvent("message", { source, data: { ccb: "html-render-escape" } }));
    };
    sendEscape(frame.contentWindow);
    expect(document.querySelector("dialog[open]")).toBe(opened);
    sendEscape(opened.querySelector("iframe")!.contentWindow);
    expect(document.querySelector("dialog")).toBeNull();
    expect(card.querySelector("iframe")).toBe(frame);

    button.click();
    const reopened = document.querySelector<HTMLDialogElement>("dialog[open]")!;
    vi.spyOn(reopened, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 40, 500, 300));
    reopened.dispatchEvent(new MouseEvent("click", { clientX: 50, clientY: 50 }));
    expect(reopened.open).toBe(true);
    reopened.dispatchEvent(new MouseEvent("click", { clientX: 10, clientY: 10 }));
    expect(document.querySelector("dialog")).toBeNull();
  } finally {
    Reflect.deleteProperty(dialog, "showModal");
    Reflect.deleteProperty(dialog, "close");
  }
});

it.each([
  "../../../desktop/common-skills/bundled/chart/",
])("uses runtime colors in the native bar chart example under %s", (base) => {
  const example = readFileSync(new URL(base + "assets/fixtures/a001.json", import.meta.url), "utf8");
  const recipe = readFileSync(new URL(base + "references/a001.md", import.meta.url), "utf8");
  expect(example).toContain("var(--c1)");
  expect(recipe).toContain("var(--fg");
  expect(example + recipe).not.toMatch(/#[\da-f]{3,8}\b|rgba?\(/i);
});

function reply(text: string, htmlRenders: MessageView["htmlRenders"] = [ref]) {
  return botBody({
    id: "placement", role: "bot", text, stamp: null, avatar: null,
    choices: null, chosen: null, answer: null, open: false, htmlRenders,
    attachments: null, replyTo: null, replyPreview: null, openable: false,
  }, {}, "bot");
}

const tag = (id = ref.id) => `<render id="${id}"/>`;
const bodyParts = (bubble: HTMLElement) => [...bubble.children].map(node =>
  node.matches(".chat-html-render") ? "chart" : node.textContent?.trim());

it("replaces a failed chart when the same streamed reply redraws with a readable document", async () => {
  let available = false;
  setHtmlRenderCard(HTML_RENDER_COMPONENT, info, async (bot, message, id) =>
    available && bot === "bot" && message === "placement" && id === ref.id ? "PCFkb2N0eXBlIGh0bWw+" : null);
  const initial = reply(tag());
  document.body.append(initial);
  await Promise.resolve();
  const failed = initial.querySelector("iframe");
  expect(failed).not.toBeNull();
  expect(JSON.parse((failed as HTMLIFrameElement & { ccbData: string }).ccbData).html).toBeNull();

  available = true;
  const redraw = keepFrames(initial, reply(tag() + "\nMore"));
  if (redraw !== initial) initial.replaceWith(redraw);
  await Promise.resolve();
  const loaded = redraw.querySelector("iframe");
  expect(JSON.parse((loaded as HTMLIFrameElement & { ccbData: string }).ccbData).html).toBe("PCFkb2N0eXBlIGh0bWw+");
  expect(loaded).not.toBe(failed);
  expect(keepFrames(redraw, reply(tag() + "\nMore text")).querySelector("iframe")).toBe(loaded);
});

it("places multiple charts among text and puts unplaced attachments above the reply", () => {
  const second = { id: "2".repeat(64), title: "Costs" };
  const third = { id: "3".repeat(64), title: "Forecast" };
  const bubble = reply(`Opening\r\n${tag()}\r\nMiddle\r\n${tag(second.id)}\r\nEnd`, [ref, second, third]);
  expect(bodyParts(bubble)).toEqual(["chart", "Opening", "chart", "Middle", "chart", "End"]);
  expect([...bubble.querySelectorAll<HTMLElement>(".chat-html-render")].map(node => inlineVisualKeys.get(node))).toEqual(
    [third, ref, second].map(item => JSON.stringify(["bot", "placement", item.id])),
  );
});

it("drops unknown, foreign, malformed and repeated IDs without drawing extra cards", () => {
  const bubble = reply([`Before`, tag("f".repeat(64)), tag("__proto__"), tag(), tag(), `After`].join("\n"));
  expect(bodyParts(bubble)).toEqual(["Before", "chart", "After"]);
  expect(bubble.textContent).not.toContain("<render");
});

it.each([
  (marker: string) => `\`\`\`html\n${marker}\n\`\`\``,
  (marker: string) => `    ${marker}`,
  (marker: string) => `> ${marker}`,
  (marker: string) => `> Quoted paragraph\n> ${marker}`,
  (marker: string) => `~~~\n${marker}`,
])("treats markers in quoted or code text as literal text", wrap => {
  const bubble = reply(wrap(tag()));
  expect(bubble.firstElementChild?.matches(".chat-html-render")).toBe(true);
  expect(bubble.querySelectorAll(".chat-html-render")).toHaveLength(1);
  expect(bubble.querySelector(".markdown")?.textContent).toContain(tag());
});

it.each(["- List item", "1. Numbered item", "| Column |\n| --- |\n| Value |", "> Quoted", "- List item\n  "])(
  "places a chart immediately after %j", prefix => {
    const line = prefix.endsWith("  ") ? prefix : prefix + "\n";
    const bubble = reply(`${line}${tag()}\nAfter`);
    expect(bubble.children[1]?.matches(".chat-html-render")).toBe(true);
    expect(bubble.textContent).not.toContain("<render");
    expect(bodyParts(bubble).at(-1)).toBe("After");
  },
);

it("uses the persisted height before loading and keeps a long reply open", async () => {
  setHtmlRenderCard(HTML_RENDER_COMPONENT, info, async () => null);
  const text = "Paragraph of text. ".repeat(1_000);
  const bubble = reply(`${text}\n${tag()}\n${text}`, [{ ...ref, height: 415 }]);
  expect(bubble.querySelector<HTMLElement>(".chat-html-render")?.style.minHeight).toBe("415px");
  document.body.append(bubble);
  for (const part of bubble.querySelectorAll<HTMLElement>(".long-reply-wrap")) {
    Object.defineProperty(part, "scrollHeight", { value: 1_200 });
  }
  await new Promise<void>(done => requestAnimationFrame(() => done()));
  expect(bubble.querySelectorAll(".long-reply")).toHaveLength(2);
  expect(bubble.querySelector(".collapsed")).toBeNull();
  expect(bubble.querySelectorAll(".markdown")).toHaveLength(2);
});

it("releases the tallest tab reservation and follows short, tall and short tab reports", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  setHtmlRenderCard(HTML_RENDER_COMPONENT, info, async () => "PCFkb2N0eXBlIGh0bWw+");
  const create = () => htmlRenderCard("bot", "tabs", { ...ref, height: 520 });
  const card = create();
  document.body.append(card);
  await Promise.resolve();
  expect(card.style.minHeight).toBe("520px");
  const frame = size(card, 120);
  await vi.advanceTimersByTimeAsync(250);
  for (const height of [120, 520, 120]) {
    size(card, height);
    expect(card.style.minHeight).toBe("");
    expect(frame.style.height).toBe(`${height}px`);
    expect(create().style.minHeight).toBe(`${height}px`);
  }
});

it("hands a long document to the loaded card page as a message instead of putting it in the page", async () => {
  const long = "A".repeat(200_000);
  setHtmlRenderCard(HTML_RENDER_COMPONENT, info, async () => long);
  const card = mount("long-reply");
  await Promise.resolve();
  await Promise.resolve();
  const frame = card.querySelector("iframe")! as HTMLIFrameElement & { ccbDocument?: string; ccbData?: string };
  expect(frame.ccbData).toBe(JSON.stringify({ title: ref.title, later: true }));
  expect(frame.ccbDocument).toBe(long);
  const posted = vi.spyOn(frame.contentWindow!, "postMessage");
  window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, data: { ccb: "want-document" } }));
  expect(posted).toHaveBeenCalledWith({ ccbDocument: long }, "*");
});

it("the card page draws a document that arrives after it, once, and only from its parent", () => {
  const script = HTML_RENDER_INFO.template.slice(HTML_RENDER_INFO.template.indexOf("<script>") + 8, HTML_RENDER_INFO.template.lastIndexOf("</script>"));
  const box = document.createElement("div");
  box.className = "hr-box";
  document.body.append(box);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => undefined }));
  (window as unknown as { ccb?: unknown }).ccb = { data: { title: "T", later: true } };
  const asked = vi.spyOn(window, "postMessage").mockImplementation(() => undefined);
  try {
    new Function(script)();
    expect(asked).toHaveBeenCalledWith({ ccb: "want-document" }, "*");
    const send = (source: Window | null, text: string) =>
      window.dispatchEvent(new MessageEvent("message", { source, data: { ccbDocument: btoa(text) } }));
    send(null, "<p>stranger</p>");
    expect(box.querySelector("iframe")).toBeNull();
    send(window, "<p>late</p>");
    send(window, "<p>again</p>");
    expect([...box.querySelectorAll("iframe")].map(frame => frame.srcdoc)).toEqual(["<p>late</p>"]);
  } finally { delete (window as unknown as { ccb?: unknown }).ccb; }
});

it("answers a card page's request for a data file with the Blob of that card's attachment, or one sentence", async () => {
  const blob = new Blob(["x"]), asked: string[][] = [];
  setHtmlRenderCard(HTML_RENDER_COMPONENT, info, async () => "PCFkb2N0eXBlIGh0bWw+", async (...ids) => {
    asked.push(ids);
    return ids[3] === "d.log" ? blob : null;
  });
  const card = mount("data-reply");
  await Promise.resolve();
  await Promise.resolve();
  const frame = card.querySelector("iframe")!;
  const posted = vi.spyOn(frame.contentWindow!, "postMessage");
  for (const [id, name] of [[1, "d.log"], [2, "gone.log"]]) {
    window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, data: { ccb: "want-data", id, name } }));
  }
  await vi.waitFor(() => expect(posted).toHaveBeenCalledTimes(2));
  expect(asked).toEqual([["bot", "data-reply", ref.id, "d.log"], ["bot", "data-reply", ref.id, "gone.log"]]);
  expect(posted).toHaveBeenCalledWith({ ccbFile: { id: 1, blob } }, "*");
  expect(posted).toHaveBeenCalledWith({ ccbFile: { id: 2, error: expect.stringContaining("gone.log") } }, "*");
});

it("the card page passes a data request up and the answer down, and says above the page that a file is missing", () => {
  const script = HTML_RENDER_INFO.template.slice(HTML_RENDER_INFO.template.indexOf("<script>") + 8, HTML_RENDER_INFO.template.lastIndexOf("</script>"));
  const box = document.createElement("div");
  box.className = "hr-box";
  document.body.append(box);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => undefined }));
  (window as unknown as { ccb?: unknown }).ccb = { data: { title: "T", html: btoa("<p>x</p>") } };
  const up = vi.spyOn(window, "postMessage").mockImplementation(() => undefined);
  try {
    new Function(script)();
    const inner = box.querySelector("iframe")!;
    const down = vi.spyOn(inner.contentWindow!, "postMessage").mockImplementation(() => undefined);
    const send = (source: Window | null, data: unknown, origin = "null") =>
      window.dispatchEvent(new MessageEvent("message", { source, data, origin }));
    // Only the card's own page is heard: not another window, and not a frame that has an origin.
    send(window, { type: "botling-data-request", id: 6, name: "d.log" });
    send(inner.contentWindow, { type: "botling-data-request", id: 6, name: "d.log" }, "https://example.com");
    expect(up).not.toHaveBeenCalled();
    send(inner.contentWindow, { type: "botling-data-request", id: 7, name: "d.log" });
    expect(up).toHaveBeenCalledWith({ ccb: "want-data", id: 7, name: "d.log" }, "*");
    // Only the chat page's word is passed down, not another frame's.
    send(null, { ccbFile: { id: 7, error: "stranger" } });
    send(window, { ccbFile: { id: 7, error: "Missing d.log." } });
    send(window, { ccbFile: { id: 8, error: "Missing d.log." } });
    expect(down).toHaveBeenCalledWith({ type: "botling-data", id: 7, blob: undefined, error: "Missing d.log." }, "*");
    expect(down).toHaveBeenCalledTimes(2);
    expect([...box.querySelectorAll(".hr-note")].map(note => note.textContent)).toEqual(["Missing d.log."]);
    expect(box.querySelector("iframe")).toBe(inner);
  } finally { delete (window as unknown as { ccb?: unknown }).ccb; }
});

it("keeps loading and reads again while a read fails for now, for the page and for a data file", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const read = vi.fn().mockRejectedValueOnce(new TransientRead()).mockRejectedValueOnce(new TransientRead()).mockResolvedValue("PCFkb2N0eXBlIGh0bWw+");
  const blob = new Blob(["x"]);
  const data = vi.fn().mockRejectedValueOnce(new TransientRead()).mockResolvedValue(blob);
  setHtmlRenderCard(HTML_RENDER_COMPONENT, info, read, data);
  const card = mount("retried");
  await vi.advanceTimersByTimeAsync(0);
  expect(card.getAttribute("aria-busy")).toBe("true");
  expect(card.querySelector("iframe")).toBeNull();
  await vi.advanceTimersByTimeAsync(4_000);
  expect(read).toHaveBeenCalledTimes(3);
  const frame = card.querySelector("iframe")!;
  const posted = vi.spyOn(frame.contentWindow!, "postMessage");
  window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, data: { ccb: "want-data", id: 1, name: "d.log" } }));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(posted.mock.calls.filter(([message]) => message && "ccbFile" in message)).toEqual([[{ ccbFile: { id: 1, blob } }, "*"]]);
});

it("says at once that a card is not there, gives up on one that keeps failing, and stops for a card that left the page", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const missing = vi.fn().mockResolvedValue(null);
  setHtmlRenderCard(HTML_RENDER_COMPONENT, info, missing);
  const gone = mount("not-there");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(missing).toHaveBeenCalledTimes(1);
  expect(gone.querySelector("iframe")).not.toBeNull();
  const busy = vi.fn().mockRejectedValue(new TransientRead());
  setHtmlRenderCard(HTML_RENDER_COMPONENT, info, busy);
  const stuck = mount("always-busy");
  // A core restart of some tens of seconds is waited out; after the last wait (123 s in all) it gives up.
  await vi.advanceTimersByTimeAsync(122_000);
  expect(busy).toHaveBeenCalledTimes(6);
  expect(stuck.querySelector("iframe")).toBeNull();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(busy).toHaveBeenCalledTimes(7);
  expect(stuck.querySelector("iframe")).not.toBeNull();
  busy.mockClear();
  mount("left").remove();
  await vi.advanceTimersByTimeAsync(130_000);
  expect(busy).toHaveBeenCalledTimes(1);
});

it("draws a draft again when the same page comes under another id", async () => {
  setHtmlRenderCard(HTML_RENDER_COMPONENT, info, async () => "PCFkb2N0eXBlIGh0bWw+");
  const draft = (id: string) => ({ id: id.repeat(64), title: "Sales", draft: true, slot: "p1" });
  const card = htmlRenderCard("bot", "redrawn", draft("2"));
  document.body.append(card);
  await vi.waitFor(() => expect(card.querySelector("iframe")).not.toBeNull());
  const first = card.querySelector("iframe");
  htmlRenderCard("bot", "redrawn", draft("3"));
  await vi.waitFor(() => expect([...card.querySelectorAll("iframe")].some(frame => frame !== first)).toBe(true));
});
