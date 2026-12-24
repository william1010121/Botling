import { historicalInlineComponent } from "./historical-inline";
import { inlineVisualKeys } from "./inline-visual-frame";
import { post } from "./bridge";
import { t } from "./i18n";
import { openMedia } from "./lightbox";
import { mediaSrc } from "./markdown";
import { frameOf } from "./frame-protocol";
import type { Action, ComponentInfo, PinSize } from "./types";
import { componentTokensCss, onComponentTokens } from "./component-tokens";
import { chatSize, resizeFrame, answerPicks, saveLimit, componentPage, type Surface, type AnswerImage, type ComponentAnswer, type AnswerHandler, type SaveHandler, type ComponentFrame, type DetailTarget } from "./component-page";
// drawBehind and reportControl are still in components.ts (M7-S30c moves them); both are used only when called, not at import.
import { drawBehind, reportControl } from "./components";
import { openTicketStep, ticketPinnedTo } from "./ticket-step";

/** runDetail calls sent to Swift, by request number: the frame that asked and its own number. */
const detailCalls = new Map<number, { source: MessageEventSource; id: number }>();
let detailRequests = 0;

/** Swift's answer to a runDetail (`ccb.detailReply`): the output's JSON, or why it failed. */
export function detailReply(requestID: number, ok: boolean, value: string): void {
  const call = detailCalls.get(requestID);
  if (!call) return;
  detailCalls.delete(requestID);
  let reply: { ccbDetail: number; ok: boolean; value?: unknown; error?: string };
  if (ok) {
    let parsed: unknown = value;
    try { parsed = JSON.parse(value); } catch { /* text as it is */ }
    reply = { ccbDetail: call.id, ok: true, value: parsed };
  } else {
    reply = { ccbDetail: call.id, ok: false, error: value };
  }
  (call.source as Window).postMessage(reply, "*");
}

/** A frame's runDetail: passed on to Swift with its card's folder, or refused at once. */
function runDetail(frame: ComponentFrame, source: MessageEventSource, id: unknown, values: unknown, save = false): void {
  if (typeof id !== "number") return;
  const refuse = (error: string) => (source as Window).postMessage({ ccbDetail: id, ok: false, error }, "*");
  const target = frame.ccbDetail;
  if (!target) {
    refuse("This component has no Detail command here (about.md needs a \"Detail command:\" line).");
    return;
  }
  const given: Record<string, string | number> = {};
  if (values && typeof values === "object" && !Array.isArray(values)) {
    for (const [key, value] of Object.entries(values as Record<string, unknown>)) {
      if (typeof value !== "string" && typeof value !== "number") {
        refuse(`The value for {${key}} must be text or a number.`);
        return;
      }
      given[key] = value;
    }
  } else if (values != null) {
    refuse("ccb.runDetail takes an object, like {hash: \"2aed630\"}.");
    return;
  }
  const requestID = ++detailRequests;
  detailCalls.set(requestID, { source, id });
  const into = save && target.card && target.command ? { card: target.card, command: target.command } : {};
  post({ type: "componentDetail", requestID, name: target.name, folder: target.folder, values: given, ...into });
}

/**
 * The height each component last had, by message and component. A redrawn frame starts at it
 * instead of collapsing to its default and growing again once loaded, which made the chat jump.
 * Kept in the page's storage too, so a chat opened after a restart has its placeholders (frames
 * not built yet) at the height they will have.
 */
const frameHeights = new Map<string, number>();
const heightsKey = "ccb.frameHeights";
/** The most heights kept; the oldest go first. */
const heightsKept = 3000;
let heightsTimer: ReturnType<typeof setTimeout> | null = null;
try {
  const saved = JSON.parse(localStorage.getItem(heightsKey) ?? "null") as unknown;
  if (saved && typeof saved === "object") {
    for (const [key, value] of Object.entries(saved as Record<string, unknown>)) {
      if (typeof value === "number" && value > 0) frameHeights.set(key, value);
    }
  }
} catch { /* no storage: heights last as long as the page */ }

/** The height a use of a component last had (`key` as `componentElement` names it: the message, then the component), or 0. */
export function rememberedHeight(key: string): number {
  return frameHeights.get(key) ?? 0;
}

/** Gives `frame` the height its page measured, and remembers it for the next time it is drawn. */
export function settleHeight(frame: ComponentFrame, height: number): void {
  frame.style.height = `${height}px`;
  if (frame.ccbKey) rememberHeight(frame.ccbKey, height);
}

function rememberHeight(key: string, height: number): void {
  if (frameHeights.get(key) === height) return;
  frameHeights.delete(key);
  frameHeights.set(key, height);
  while (frameHeights.size > heightsKept) frameHeights.delete(frameHeights.keys().next().value!);
  heightsTimer ??= setTimeout(() => {
    heightsTimer = null;
    try { localStorage.setItem(heightsKey, JSON.stringify(Object.fromEntries(frameHeights))); } catch { /* full or blocked */ }
  }, 1000);
}

/**
 * Lazy frames. A chat's component frames are built only once they come within `lazyMargin`
 * pixels of the visible part of the chat: a long chat holds tens of components, and building
 * every one at once (each its own page, scripts and all) took seconds on opening it. Until then
 * the frame is an empty placeholder at the height it last had (or `placeholderHeight`), so the
 * scroll position does not move when it is built. Pinned, Board and floating copies are always
 * on show and are built at once, as is everything when the page has no IntersectionObserver.
 */
export const lazyMargin = 1500;
export const placeholderHeight = 200;
const nearWork = new Map<Element, () => void>();
let nearObserver: IntersectionObserver | null | undefined;

function observer(): IntersectionObserver | null {
  if (nearObserver !== undefined) return nearObserver;
  if (typeof IntersectionObserver === "undefined") return (nearObserver = null);
  nearObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const work = nearWork.get(entry.target);
      forgetNear(entry.target);
      work?.();
    }
  }, { root: document.getElementById("scroller"), rootMargin: `${lazyMargin}px 0px` });
  return nearObserver;
}

/** Calls `work` once `element` comes near the visible chat; false (nothing done) when it cannot tell. */
export function whenNear(element: Element, work: () => void): boolean {
  const watcher = observer();
  if (!watcher) return false;
  nearWork.set(element, work);
  watcher.observe(element);
  return true;
}

function forgetNear(element: Element): void {
  if (!nearWork.delete(element)) return;
  nearObserver?.unobserve(element);
}

/**
 * Does the waiting work of everything already near the visible chat, measured now: called once
 * a redraw has settled, so what shows when a chat opens is built at once (the observer reports
 * only at the next rendering, which a window drawn offscreen, as for a snapshot, never has).
 */
export function buildNear(): void {
  if (!nearWork.size) return;
  const box = document.getElementById("scroller")?.getBoundingClientRect();
  if (!box || box.height <= 0) return;
  const [top, bottom] = [box.top - lazyMargin, box.bottom + lazyMargin];
  for (const [element, work] of [...nearWork]) {
    if (!element.isConnected) continue;
    const rect = element.getBoundingClientRect();
    // Hidden (a folded part, the Board showing instead): it waits.
    if (rect.width <= 0 && rect.height <= 0) continue;
    if (rect.bottom < top || rect.top > bottom) continue;
    forgetNear(element);
    work();
  }
}

/**
 * The tokens changed (component-tokens.ts): every component frame on this page that was built with tokens is told the new
 * stylesheet (it keeps what it shows); one built without (no plugin had set any then) is built again with them, as a frame
 * that was not built yet is. A frame that is not on the page is left alone.
 */
export function applyTokens(root: ParentNode = document): void {
  const css = componentTokensCss();
  for (const frame of root.querySelectorAll<ComponentFrame>("iframe.component-frame")) {
    // Not built yet: its page is made again, so it is built with the tokens of the time it comes near.
    if (frame.ccbPending != null) {
      if (frame.ccbBuild) { frame.ccbPending = frame.ccbBuild(); frame.ccbTokens = css !== ""; }
      continue;
    }
    if (frame.ccbTokens) { frame.contentWindow?.postMessage({ ccbTokens: css }, "*"); continue; }
    if (!frame.ccbBuild || css === "") continue;
    frame.ccbTokens = true;
    frame.srcdoc = frame.ccbBuild();
  }
}
onComponentTokens(() => applyTokens());

/** Stops waiting for the frames and cards in `root` to come near: they are gone from the page. */
export function releaseFrames(root: Element): void {
  if (!nearWork.size) return;
  forgetNear(root);
  for (const element of waitingIn(root)) forgetNear(element);
}

/** The frames not built yet and the cards waiting for their first run in `root`. */
function waitingIn(root: Element): Element[] {
  return [...root.querySelectorAll<ComponentFrame>("iframe.component-frame, .command-waiting, .md-plot-card, .chat-html-render")]
    .filter((element) => !(element instanceof HTMLIFrameElement) || !frameBuilt(element));
}

/** Gives a lazy frame its page now (it came near the visible chat). */
function buildFrame(frame: ComponentFrame): void {
  forgetNear(frame);
  const page = frame.ccbPending;
  if (page == null) return;
  frame.ccbPending = null;
  frame.classList.remove("pending");
  frame.srcdoc = page;
}

/** Whether every component frame in `element` has its page. */
export function builtFrames(element: Element): boolean {
  return [...element.querySelectorAll<HTMLIFrameElement>("iframe.component-frame")].every(frameBuilt);
}

/** Whether the frame has its page (a lazy one is not built until it comes near). */
export function frameBuilt(frame: HTMLIFrameElement): boolean {
  return (frame as ComponentFrame).ccbPending == null;
}

/**
 * A frame above the visible part of the chat changed height (it was built, or its content
 * grew): the chat scrolls so that what you are reading stays where it is. Chromium's scroll
 * anchoring may have done that already (WebKit has none), so only what is still left is scrolled.
 */
export function keepReading(frame: HTMLElement, before: DOMRect, height: number, edge: "top" | "bottom" = "bottom"): void {
  const scroller = frame.closest<HTMLElement>("#scroller");
  if (!scroller) return;
  if (height === before.height || before[edge] > scroller.getBoundingClientRect().top + 1) return;
  scroller.scrollTop += frame.getBoundingClientRect().bottom - before.bottom;
}

const attachmentSettleTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

function sizeAttachment(frame: ComponentFrame, attachment: HTMLElement, height: number): void {
  const before = attachment.getBoundingClientRect();
  const loading = attachment.hasAttribute("aria-busy");
  const timer = attachmentSettleTimers.get(attachment);
  if (loading && height < parseFloat(attachment.style.minHeight)) {
    // A title can report its height before the plot draws. Retain the reservation and cached height briefly.
    frame.style.height = `${height}px`;
    if (timer === undefined) {
      attachmentSettleTimers.set(attachment, setTimeout(() => {
        attachmentSettleTimers.delete(attachment);
        if (attachment.isConnected) finishAttachment(frame, attachment, parseFloat(frame.style.height));
      }, 250));
    }
    return;
  }
  if (timer !== undefined) {
    clearTimeout(timer);
    attachmentSettleTimers.delete(attachment);
  }
  if (loading) finishAttachment(frame, attachment, height);
  else {
    settleHeight(frame, height);
    keepReading(attachment, before, attachment.getBoundingClientRect().height);
  }
}

function finishAttachment(frame: ComponentFrame, attachment: HTMLElement, height: number): void {
  const before = attachment.getBoundingClientRect();
  settleHeight(frame, height);
  attachment.removeAttribute("aria-busy");
  attachment.style.minHeight = "";
  attachment.querySelector(".md-plot-skeleton")?.remove();
  keepReading(attachment, before, attachment.getBoundingClientRect().height, height > before.height ? "top" : "bottom");
}

// Frames are found by their window when they speak (frame-protocol.ts), so a message sent before the
// frame's own load event is not lost. A library component is no plugin's: it has no call or command.
window.addEventListener("message", (event) => {
  const message = event.data as { ccb?: string; step?: unknown; height?: number; index?: number; text?: string; images?: unknown; url?: string; label?: string; scope?: unknown; commit?: unknown; spec?: unknown; id?: unknown; values?: unknown };
  if (!message?.ccb) return;
  const frame = frameOf(document.querySelectorAll<ComponentFrame>("iframe.component-frame"), event.source);
  if (!frame) return;
  if (message.ccb === "size" && typeof message.height === "number" && message.height > 0) {
    // A drawing behind the shown frame takes no room and writes no height yet (not the visible one, not the remembered one):
    // what it measured counts once it takes the shown frame's place (`drawBehind`).
    if (frame.classList.contains("incoming")) {
      frame.ccbSized = message.height;
      return;
    }
    // A chart card's new version waiting unseen sizes itself (html-render-card.ts).
    if (frame.ccbSizing) return frame.ccbSizing(message.height);
    const attachment = frame.closest<HTMLElement>(".chat-html-render");
    if (attachment) sizeAttachment(frame, attachment, message.height);
    else {
      const before = frame.getBoundingClientRect();
      settleHeight(frame, message.height);
      keepReading(frame, before, message.height);
    }
  } else if (message.ccb === "ready" && typeof message.height === "number" && Number.isFinite(message.height) && message.height >= 0) {
    // A page handed over to says it is painted and its pictures decoded, and how tall it is (0: nothing in it): only a frame behind the shown one waits for it.
    frame.ccbReady?.(message.height);
  } else if (message.ccb === "hover") {
    // A sandboxed frame can take the pointer out of the host document’s :hover chain.
    frame.closest(".board-card, .pin-sheet, .float-card, .chat-html-render")?.classList.toggle("hovered", !!(message as { on?: unknown }).on);
  } else if (message.ccb === "want-document") {
    // A long html_render document, which the card page is too small to carry (html-render-card.ts).
    if (frame.ccbDocument) (event.source as Window).postMessage({ ccbDocument: frame.ccbDocument }, "*");
  } else if (message.ccb === "want-data") {
    // An html_render page reading a data file; it names a file of its own attachment, never a path.
    const { id, name } = message as { id?: unknown; name?: unknown };
    const source = event.source as Window;
    if (!frame.ccbFile || typeof id !== "number" || typeof name !== "string") return;
    const answer = (blob: Blob | null) => source.postMessage({ ccbFile: blob ? { id, blob } : { id, error: t("chart.dataMissing", { name }) } }, "*");
    void frame.ccbFile(name).then(answer, () => answer(null));
  } else if (message.ccb === "open-step") {
    // A node of a chart pinned to a ticket (html-render-card.ts), in the pane or in the reply that drew it; any other card names
    // no ticket. The app page checks the step.
    if (frame.ccbAttachment) frame.ccbTicket = ticketPinnedTo(frame.ccbAttachment.messageId, frame.ccbAttachment.renderId);
    if (frame.ccbTicket && typeof message.step === "string") openTicketStep(frame.ccbTicket, message.step);
  } else if (message.ccb === "html-failed") {
    frame.ccbFailed?.();
  } else if (message.ccb === "html-render-escape") {
    frame.closest<HTMLDialogElement>("dialog.html-render-dialog")?.close();
  } else if (message.ccb === "answer" && frame.ccbAnswer) {
    const images = answerImages(message.images);
    const picks = answerPicks((message as { picks?: unknown }).picks);
    if (picks) frame.ccbAnswer({ picks });
    else if (typeof message.index === "number" && Number.isInteger(message.index)) frame.ccbAnswer({ index: message.index, ...(typeof message.text === "string" && message.text.trim() ? {text: message.text} : {}), ...(images.length ? {images} : {}) });
    else if (images.length) frame.ccbAnswer({ text: typeof message.text === "string" ? message.text : "", images });
    else if (typeof message.text === "string" && message.text.trim() !== "") frame.ccbAnswer({ text: message.text });
  } else if (message.ccb === "open" && typeof message.url === "string" && message.url !== "") {
    // Opened full-size the way a link chip is: a picture in the lightbox, a page in a window of its own.
    // A picture the card shows (its data names it): the lightbox shows that one, loaded as the card loads it.
    const card = cardPicture(frame.ccbImages, message.url);
    openMedia(message.url, typeof message.label === "string" ? message.label : "", card ? mediaSrc(card) : undefined);
  } else if (message.ccb === "status") {
    // Only a copy with a chip to set (a pin's) has somewhere for it to go.
    frame.ccbStatus?.(message as { clear?: unknown; text?: unknown; tone?: unknown });
  } else if (message.ccb === "live") {
    // It takes new data itself (ccb.onData): a redraw with only new data keeps it.
    frame.ccbLive = true;
  } else if (message.ccb === "save" && frame.ccbSave) {
    const data = (message as { data?: unknown }).data;
    if (typeof data !== "string" || data === "" || data.length > saveLimit) return;
    // The frame shows this data already: a redraw with it keeps the frame.
    if (frame.ccbDrawnFor) frame.ccbDrawn = frame.ccbDrawnFor(data);
    frame.ccbData = data;
    frame.ccbSave(data);
  } else if (message.ccb === "runDetail" && event.source) {
    runDetail(frame, event.source, message.id, message.values, (message as { save?: unknown }).save === true);
  }
});

/** The path a file URL or absolute path names, else null. */
function localPath(text: string): string | null {
  const value = text.trim();
  if (/^file:/i.test(value)) {
    try { return decodeURIComponent(new URL(value).pathname); } catch { return null; }
  }
  return value.startsWith("/") && !value.startsWith("//") ? value : null;
}

/** The URL a card loads a picture its data names from (`images`, by the data's text), for the file URL or path it opens; else null. */
export function cardPicture(images: Record<string, string> | undefined, url: string): string | null {
  if (!images) return null;
  if (images[url]) return images[url]!;
  const path = localPath(url);
  if (!path) return null;
  for (const [named, shown] of Object.entries(images)) if (localPath(named) === path) return shown;
  return null;
}

/** The pictures in a component's answer that are well formed; anything else is dropped. */
export function answerImages(value: unknown): AnswerImage[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is AnswerImage => !!item && typeof item.name === "string" && typeof item.base64 === "string" && item.base64 !== "")
    .map((item) => ({ name: item.name.trim() || "Picture.png", base64: item.base64 }));
}

/**
 * What an answer posts to Swift for message `messageID`: a pick, or words (with any pictures).
 * Nothing for an empty answer.
 */
export function answerAction(messageID: string, answer: ComponentAnswer): Action | null {
  if (answer.picks?.length) return { type: "answer", messageID, text: "", picks: answer.picks };
  if (answer.index !== undefined) return { type: "choose", messageID, index: answer.index, ...(answer.text?.trim() ? { text: answer.text } : {}), ...(answer.images?.length ? { images: answer.images } : {}) };
  const text = answer.text ?? "";
  const images = answer.images ?? [];
  if (images.length) return { type: "answer", messageID, text, images };
  if (text.trim() !== "") return { type: "answer", messageID, text };
  return null;
}

/**
 * A component with its report flag beside it (shown on hover), or nothing if no template.
 * `key` names this use of it (the message it is in), so a redraw keeps its height. `lazy`: in the
 * chat's history, its frame is built only once it comes near the visible chat (`whenNear`).
 */
export function componentElement(
  name: string,
  info: ComponentInfo | undefined,
  data: string,
  onAnswer: AnswerHandler | null,
  key?: string,
  images?: Record<string, string> | null,
  detail?: DetailTarget | null,
  size?: PinSize,
  surface: Surface = "chat",
  fill = surface === "board",
  onSave: SaveHandler | null = null,
  lazy = false,
): HTMLElement | null {
  if (surface === "board" || surface === "pinned") info ??= historicalInlineComponent(name);
  if (!info) return null;
  const wrap = document.createElement("div");
  wrap.className = surface === "chat" ? "component ic-card" : "component";
  if (surface === "chat") wrap.dataset.card = "component";
  wrap.dataset.surface = surface;
  const frame = document.createElement("iframe") as ComponentFrame;
  frame.className = "component-frame";
  frame.setAttribute("sandbox", "allow-scripts");
  // Named for VoiceOver, not with a title: that is a hover tooltip poking out of the reply.
  frame.setAttribute("aria-label", name);
  frame.ccbAnswer = onAnswer;
  frame.ccbSave = onSave;
  frame.ccbDetail = detail ?? null;
  frame.ccbImages = images ?? {};
  if (key) {
    frame.ccbKey = `${key}/${name}`;
    const height = frameHeights.get(frame.ccbKey);
    if (height) frame.style.height = `${height}px`;
  }
  // What it shows; the order of the pictures does not count (a Swift dictionary has none).
  const pictures = Object.entries(images ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  frame.ccbDrawnFor = (shown: string) => JSON.stringify([name, info.template, info.version, shown, pictures, fill, !!onSave]);
  frame.ccbDrawn = frame.ccbDrawnFor(data);
  // All of it but the data: a frame that takes live data (ccb.onData) is kept when only that changes.
  frame.ccbShape = JSON.stringify([name, info.template, info.version, pictures, fill, !!onSave]);
  frame.ccbData = data;
  const drawnSize = size ?? chatSize(info);
  frame.ccbSize = drawnSize;
  const page = componentPage(info.template, data, images ?? {}, drawnSize, surface, fill, !!onSave, true);
  // Built with tokens, it takes later changes live; built without, a first set rebuilds it (`applyTokens`). It is rebuilt from what it shows now.
  frame.ccbTokens = componentTokensCss() !== "";
  frame.ccbBuild = (quick) => componentPage(info.template, frame.ccbData ?? data, frame.ccbImages ?? {}, frame.ccbSize ?? drawnSize, surface, fill, !!onSave, quick ? "quick" : true);
  if (lazy && whenNear(frame, () => buildFrame(frame))) {
    // A placeholder until it comes near, as tall as it will be (or a guess, kept from then on).
    frame.ccbPending = page;
    frame.classList.add("pending");
    if (!frame.style.height) frame.style.height = `${placeholderHeight}px`;
  } else {
    frame.srcdoc = page;
  }
  // Resized before its page ran: tell it once it has loaded.
  frame.addEventListener("load", () => {
    if (frame.ccbSize && frame.ccbSize !== drawnSize) resizeFrame(frame, frame.ccbSize);
  });
  wrap.append(frame, reportControl(name, info));
  return wrap;
}

/**
 * Brings the drawn message `old` up to its redraw `fresh` while keeping the component frames
 * and completed-fence visuals that show the same thing. A frame given a new page, or taken out
 * of the page even for a moment, loads again (it flickered on every streamed word or status change). Everything else
 * is `fresh`'s, with its own click handlers. Returns the element to keep: `old` (still where it
 * was) if any frame was kept, otherwise `fresh`, which the caller puts in its place.
 */
export function keepFrames(old: HTMLElement, fresh: HTMLElement): HTMLElement {
  const replaced = () => {
    releaseFrames(old);
    return fresh;
  };
  if (old.tagName !== fresh.tagName) return replaced();
  const oldFrames = new Map<string, ComponentFrame>();
  for (const frame of old.querySelectorAll<ComponentFrame>("iframe.component-frame")) {
    // A frame still drawing new data behind the one on screen stands for nothing yet.
    if (frame.classList.contains("incoming")) continue;
    if (frame.ccbKey && frame.ccbDrawn && !oldFrames.has(frame.ccbKey)) oldFrames.set(frame.ccbKey, frame);
  }
  // Each fresh element kept as its old one: the frames, and the elements around them.
  const kept = new Map<Element, Element>([[fresh, old]]);
  const keptFrames = new Set<Element>();
  const behind: [ComponentFrame, ComponentFrame][] = [];
  const keepElement = (next: Element, before: Element): boolean => {
    const pairs: [Element, Element][] = [];
    let a: Element | null = next;
    let b: Element | null = before;
    while (a && b && a !== fresh && b !== old && a.tagName === b.tagName) {
      pairs.push([a, b]);
      a = a.parentElement;
      b = b.parentElement;
    }
    if (a !== fresh || b !== old) return false;
    if (pairs.some(([x, y]) => (kept.has(x) && kept.get(x) !== y) || (!kept.has(x) && [...kept.values()].includes(y)))) return false;
    for (const [x, y] of pairs) kept.set(x, y);
    keptFrames.add(next);
    return true;
  };
  const oldVisuals = new Map<string, Element>();
  // A chart attachment's key is its own, so it is kept when a card before it comes or goes; a fence's key is its source.
  const visualKey = (card: Element, position: number, key: string) => `${card.classList.contains("chat-html-render") ? "" : position}\n${key}`;
  old.querySelectorAll(".md-plot-card, .md-mermaid-card, .chat-html-render").forEach((card, position) => {
    const key = inlineVisualKeys.get(card);
    if (key !== undefined) oldVisuals.set(visualKey(card, position, key), card);
  });
  fresh.querySelectorAll(".md-plot-card, .md-mermaid-card, .chat-html-render").forEach((card, position) => {
    const key = inlineVisualKeys.get(card);
    const before = key === undefined ? undefined : oldVisuals.get(visualKey(card, position, key));
    if (before) keepElement(card, before);
  });
  for (const frame of fresh.querySelectorAll<ComponentFrame>("iframe.component-frame")) {
    const before = frame.ccbKey ? oldFrames.get(frame.ccbKey) : undefined;
    if (!before) continue;
    // Only its data changed, and it takes new data itself: kept, and sent the data. Not while another drawing is on its way
    // behind it (that one is the frame's next picture; what the shown frame is sent would be shown and then replaced).
    const changed = before.ccbDrawn !== frame.ccbDrawn;
    const sameShape = before.ccbShape === frame.ccbShape;
    const live = changed && !!before.ccbLive && sameShape && !before.ccbIncoming;
    // Its data or its page changed (another template, version or picture map) and it draws only as it loads: it stays on
    // screen, as tall as it is, while a new frame draws the new page behind it, and gives way once that is ready (a frame
    // given a new page, or one replaced by an empty one, goes blank while it loads).
    const redraw = changed && !live && frameBuilt(before);
    if (changed && !live && !redraw) continue;
    if (!keepElement(frame, before)) continue;
    oldFrames.delete(frame.ccbKey!);
    (before as ComponentFrame).ccbAnswer = frame.ccbAnswer;
    (before as ComponentFrame).ccbSave = frame.ccbSave;
    (before as ComponentFrame).ccbDetail = frame.ccbDetail;
    if (frame.ccbSize && before.ccbSize !== frame.ccbSize) resizeFrame(before, frame.ccbSize);
    if (redraw) behind.push([before, frame]);
    if (live) {
      before.ccbDrawn = frame.ccbDrawn;
      before.ccbData = frame.ccbData;
      before.contentWindow?.postMessage({ ccbData: frame.ccbData }, "*");
    }
  }
  if (!keptFrames.size) return replaced();
  // The fresh copies of kept frames are dropped, and so are the old elements nothing kept.
  for (const frame of keptFrames) forgetNear(frame);
  const waiting = waitingIn(old);
  const patch = (target: Element, source: Element) => {
    for (const { name } of [...target.attributes]) {
      if (!source.hasAttribute(name)) target.removeAttribute(name);
    }
    for (const { name, value } of [...source.attributes]) {
      if (target.getAttribute(name) !== value) target.setAttribute(name, value);
    }
    const wanted = [...source.childNodes].flatMap((child): Node[] => {
      const match = child instanceof Element ? kept.get(child) : undefined;
      if (!match) return [child];
      if (!keptFrames.has(child as Element)) patch(match, child as Element);
      // The frame drawing its new data behind it stays where it is too.
      const incoming = (match as ComponentFrame).ccbIncoming;
      return incoming && incoming.parentNode === target ? [match, incoming] : [match];
    });
    const keep = new Set<Node>(wanted);
    for (const child of [...target.childNodes]) {
      if (!keep.has(child)) child.remove();
    }
    let cursor = target.firstChild;
    for (const node of wanted) {
      if (node === cursor) cursor = cursor.nextSibling;
      // A node that only changes place moves without leaving the page, so a frame in it does not load again.
      else if (node.parentNode === target && target.isConnected && "moveBefore" in target) (target as Element & { moveBefore(node: Node, before: Node | null): void }).moveBefore(node, cursor);
      else target.insertBefore(node, cursor);
    }
  };
  patch(old, fresh);
  for (const [shown, next] of behind) drawBehind(shown, next);
  for (const element of waiting) if (!old.contains(element)) forgetNear(element);
  return old;
}
