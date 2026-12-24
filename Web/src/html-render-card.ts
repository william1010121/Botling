import { TransientRead } from "../../desktop/src/contract/html-render";
import { post } from "./bridge";
import { componentElement, keepReading, placeholderHeight, rememberedHeight, whenNear } from "./component-frames";
import type { ComponentFrame } from "./component-page";
import { t } from "./i18n";
import { icon, iconButton } from "./inline-card";
import { inlineVisualKeys } from "./inline-visual-frame";
import { createCopyButton } from "./markdown-cards";
import { openReportBox } from "./report-box";
import type { ComponentInfo, MessageView } from "./types";

type ReadHtmlRender = (botId: string, messageId: string, renderId: string) => Promise<string | null>;
type ReadHtmlData = (botId: string, messageId: string, renderId: string, name: string) => Promise<Blob | null>;
let renderer: { name: string; info: ComponentInfo; read: ReadHtmlRender; data: ReadHtmlData } | undefined;

export function setHtmlRenderCard(name: string, info: ComponentInfo, read: ReadHtmlRender, data: ReadHtmlData = async () => null): void {
  renderer = { name, info, read, data };
  keptDocuments.clear();
  keptSize = 0;
}

/**
 * The documents of the last attached charts, so a chat come back to draws them without a skeleton. An attached render id
 * never names another document (html_render refuses that); a draft's does, so drafts are not kept. Only the documents:
 * data files are read each time.
 */
export const keptLimit = { documents: 24, characters: 16_000_000 };
const keptDocuments = new Map<string, string>();
let keptSize = 0;
const documentKey = (botId: string, messageId: string, renderId: string) => JSON.stringify([botId, messageId, renderId]);

function forgetDocument(key: string): void {
  keptSize -= keptDocuments.get(key)?.length ?? 0;
  keptDocuments.delete(key);
}

function keepDocument(key: string, html: string): void {
  forgetDocument(key);
  if (html.length > keptLimit.characters) return;
  keptDocuments.set(key, html);
  keptSize += html.length;
  while (keptDocuments.size > keptLimit.documents || keptSize > keptLimit.characters) forgetDocument(keptDocuments.keys().next().value!);
}

/** The kept document of an attached chart, which now is the newest; null when there is none. */
function keptDocument(botId: string, messageId: string, ref: Ref): string | null {
  if (ref.draft) return null;
  const key = documentKey(botId, messageId, ref.id);
  const html = keptDocuments.get(key);
  if (html === undefined) return null;
  keepDocument(key, html);
  return html;
}

/** An attached chart's answer, kept; called as it arrives, so the card still gets it in that tick. */
function keep(botId: string, messageId: string, ref: Ref, html: string | null): void {
  if (html && !ref.draft) keepDocument(documentKey(botId, messageId, ref.id), html);
}

/** The waits before a read that failed for a passing reason is made again; after the last, the card says it cannot load. */
const RETRY_WAITS = [1_000, 3_000, 9_000, 20_000, 30_000, 60_000];

/**
 * `read`, asked again while it fails for a passing reason and the card is still `wanted`. A failed answer is never kept.
 * By callback, so an answer that comes at once reaches the card in the same tick as a bare read.
 */
function patiently<T>(read: () => Promise<T>, wanted: () => boolean, done: (value: T) => void, failed: (error: unknown) => void, attempt = 0): void {
  void read().then(done, (error: unknown) => {
    if (!(error instanceof TransientRead) || attempt >= RETRY_WAITS.length || !wanted()) return failed(error);
    setTimeout(() => wanted() ? patiently(read, wanted, done, failed, attempt + 1) : failed(error), RETRY_WAITS[attempt]);
  });
}

/** Whether a chart card offers 「這張不好」 (its ⋯ menu): only in a chat the app says can take it (`ChatState.badChart`), never a read-only view. */
export const badChart = { enabled: false };

/** The chart menu open now (one at a time). */
let openMenu: (() => void) | null = null;

/**
 * ⋯ on a chart card: 「這張不好」 asks what is wrong (one optional line) and sends it; the app asks the chart's bot to redraw
 * it and files it in the chart case library (`chat.badChart`). The toolbar stays shown while the menu or the box is open.
 */
function chartMenu(card: HTMLElement, messageId: string, renderId: string): HTMLButtonElement {
  const button = iconButton("more", t("chart.more"), undefined, "chart-more");
  button.setAttribute("aria-haspopup", "menu");
  const hold = (on: boolean) => card.classList.toggle("hovered", on);
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    const wasOpen = button.getAttribute("aria-expanded") === "true";
    openMenu?.();
    if (wasOpen) return;
    const menu = document.createElement("div");
    menu.className = "message-menu chart-menu";
    menu.setAttribute("role", "menu");
    const close = () => {
      menu.remove();
      button.setAttribute("aria-expanded", "false");
      hold(false);
      if (openMenu === close) openMenu = null;
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
    };
    const outside = (down: Event) => { if (!(down.target instanceof Node && (menu.contains(down.target) || button.contains(down.target)))) close(); };
    const escape = (key: KeyboardEvent) => { if (key.key === "Escape") close(); };
    const bad = document.createElement("button");
    bad.type = "button";
    bad.setAttribute("role", "menuitem");
    bad.textContent = t("chart.bad");
    bad.addEventListener("click", () => {
      close();
      hold(true);
      openReportBox(button, {
        question: t("chart.badQuestion"), placeholder: t("chart.badPlaceholder"), pictures: false, oneLine: true,
        send: (text) => post({ type: "badChart", messageID: messageId, renderID: renderId, text }),
        onClose: () => hold(false),
      });
    });
    menu.append(bad);
    const box = button.getBoundingClientRect();
    menu.style.top = `${box.bottom + 4}px`;
    menu.style.left = `${Math.max(8, box.right - 180)}px`;
    document.body.append(menu);
    button.setAttribute("aria-expanded", "true");
    hold(true);
    openMenu = close;
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    bad.focus();
  });
  return button;
}

function plotSkeleton(): HTMLElement {
  const skeleton = document.createElement("div");
  skeleton.className = "md-plot-skeleton";
  skeleton.setAttribute("aria-hidden", "true");
  for (const height of [34, 58, 46, 76, 62, 88]) {
    const bar = document.createElement("i");
    bar.style.height = `${height}%`;
    skeleton.append(bar);
  }
  return skeleton;
}

/** The longest base64 document that goes inside the card page; a longer one is handed to the loaded page as a message. */
const INLINE_DOCUMENT = 180_000;

/** The card's component: its data holds the document, or (a long one) says to ask for it. */
function htmlComponent(drawn: Drawn, render: Renderer, html: string | null, expanded: boolean, key?: string): HTMLElement | null {
  const { title } = drawn.ref;
  const later = html !== null && html.length > INLINE_DOCUMENT;
  const data = { title, ...(later ? { later } : { html }), ...(expanded ? { expanded } : {}) };
  const component = componentElement(render.name, render.info, JSON.stringify(data), null, key);
  const frame = component?.querySelector<ComponentFrame>("iframe");
  if (frame && later) frame.ccbDocument = html;
  if (frame && drawn.ticket) frame.ccbTicket = drawn.ticket;
  if (frame && !drawn.pinned) frame.ccbAttachment = { messageId: drawn.messageId, renderId: drawn.ref.id };
  // Read when the page asks, by the card's attachment as it is then (a draft's frame stays when html_render attaches it).
  // The pane hides a pinned card whose page throws or cannot read a file: the run's own row says what there is to say.
  const failed = drawn.pinned ? () => { drawn.card.dataset.failed = ""; } : undefined;
  if (frame) frame.ccbFailed = failed;
  if (frame) frame.ccbFile = name => new Promise((resolve, reject) =>
    patiently(() => render.data(drawn.botId, drawn.messageId, drawn.ref.id, name), () => frame.isConnected,
      blob => { if (!blob) failed?.(); resolve(blob); }, error => { failed?.(); reject(error); }));
  return component;
}

function expandHtml(label: string, mount: () => HTMLElement | null): void {
  const component = mount();
  if (!component) return;
  component.querySelector(".component-side")?.remove();
  const dialog = document.createElement("dialog");
  dialog.className = "md-plot-sheet html-render-dialog";
  dialog.setAttribute("aria-label", label);
  const close = iconButton("close", t("common.close"), () => dialog.close(), "md-plot-close");
  const controls = document.createElement("div");
  controls.className = "html-render-dialog-actions";
  controls.append(close);
  dialog.append(controls, component);
  dialog.addEventListener("click", event => {
    if (event.target !== dialog) return;
    const { left, right, top, bottom } = dialog.getBoundingClientRect();
    if (event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom) dialog.close();
  });
  dialog.addEventListener("cancel", event => {
    event.preventDefault();
    dialog.close();
  });
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}

/** Copies the card's render id (the `<render id="…"/>` the bot wrote), so the user can paste it into a message about this card. */
function copyIdButton(renderId: string): HTMLButtonElement {
  const button = createCopyButton(() => renderId, t("chart.copyId"), { copy: icon("copy", 15), done: icon("check", 15) });
  button.classList.add("ic-icon-btn", "chart-copy-id");
  return button;
}

type Ref = NonNullable<MessageView["htmlRenders"]>[number];
type Renderer = NonNullable<typeof renderer>;
/** One card on the page: what it should show (`ref`) and, once its frame is in, the document it drew. */
interface Drawn { card: HTMLElement; key: string; botId: string; messageId: string; ref: Ref; ticket?: string; html?: string | null; shownId?: string; pinned?: boolean }

/**
 * Cards with a slot (a draft from html_preview, and what takes its place): the one on screen stays (`keepFrames` keeps it by
 * its key) and is brought up to date here, so it never goes blank or loads again for the same document.
 */
const slotted = new Map<string, Drawn>();
/** The slot an attached card took over, so the finished reply (which names none) keeps the card's key. */
const slotOf = new Map<string, string>();

/** The hover actions of an attached card, or a draft's quiet "still being checked" eye. */
function dress(drawn: Drawn, render: Renderer): void {
  const { card, ref, html, messageId } = drawn;
  const report = card.querySelector(".component-side");
  card.querySelectorAll(":scope > .md-plot-actions, :scope > .html-draft-mark").forEach(old => old.remove());
  if (ref.draft) {
    const mark = document.createElement("span");
    mark.className = "html-draft-mark";
    mark.setAttribute("role", "img");
    mark.setAttribute("aria-label", t("chart.checking"));
    mark.title = t("chart.checking");
    mark.append(...iconButton("eye", t("chart.checking")).childNodes);
    card.append(mark);
    return;
  }
  const actions = document.createElement("div");
  actions.className = "md-plot-actions";
  if (ref.id) actions.append(copyIdButton(ref.id));
  if (html) {
    actions.append(iconButton("expand", t("chart.expand"), () => {
      // Separate frames let the larger chart reflow without reloading the inline chart.
      expandHtml(ref.title, () => htmlComponent(drawn, render, html, true));
    }));
  }
  if (report) actions.append(report);
  if (html && badChart.enabled) actions.append(chartMenu(card, messageId, ref.id));
  card.append(actions);
}

function cardFrame(drawn: Drawn, render: Renderer, html: string | null): { component: HTMLElement; frame: HTMLIFrameElement } | null {
  const component = htmlComponent(drawn, render, html, false, drawn.key);
  const frame = component?.querySelector("iframe");
  if (!component || !frame) return null;
  frame.setAttribute("aria-label", drawn.ref.title);
  return { component, frame };
}

function showHtml(drawn: Drawn, render: Renderer, html: string | null): void {
  const { card } = drawn;
  if (!card.isConnected) return;
  // A failed read must not pin the error frame across streamed redraws. Keep pending and loaded cards stable.
  if (!html) inlineVisualKeys.delete(card);
  const made = cardFrame(drawn, render, html);
  if (!made) return;
  // The outer frame starts empty. Reserve space on the card until a real ccb size arrives.
  made.frame.style.height = "0px";
  drawn.html = html;
  drawn.shownId = drawn.ref.id;
  card.append(made.component);
  dress(drawn, render);
}

/** How long a new version's frame keeps reporting its size before it takes the old one's place, and the longest wait. */
const SWAP_SETTLE = 250;
const SWAP_LIMIT = 3_000;
/** How long the old frame stays, unseen, after the page drew the new one in its place. */
const SWAP_OVERLAP = 100;

/** A new document for a card on screen: drawn unseen behind the shown one, which stays until the new one has a size. */
function swapDocument(drawn: Drawn, render: Renderer, html: string | null): void {
  const { card } = drawn;
  const made = cardFrame(drawn, render, html);
  if (!made) return;
  drawn.html = html;
  drawn.shownId = drawn.ref.id;
  const { component } = made;
  const frame = made.frame as ComponentFrame;
  // The card keeps one report button, also when a version still waiting unseen is dropped for a newer one.
  const side = card.querySelector(".component-side");
  if (side) {
    component.querySelector(".component-side")?.remove();
    component.append(side);
  }
  for (const waiting of card.querySelectorAll(":scope > .html-draft-next")) waiting.remove();
  const old = card.querySelector<HTMLElement>(":scope > .component");
  // Nothing to keep on screen yet: the new one simply takes its place under the skeleton.
  if (!old || card.hasAttribute("aria-busy")) {
    frame.style.height = "0px";
    if (old) old.replaceWith(component);
    else card.append(component);
    return;
  }
  component.classList.add("html-draft-next");
  old.after(component);
  let settle: ReturnType<typeof setTimeout> | undefined;
  const swap = () => {
    clearTimeout(settle);
    clearTimeout(limit);
    frame.ccbSizing = undefined;
    if (!component.isConnected) return;
    const before = card.getBoundingClientRect();
    // The old frame's picture goes the moment it leaves the page, a picture before the new one shows: it fades from sight first.
    old.classList.add("html-draft-next");
    component.classList.remove("html-draft-next");
    // Counted from pictures the page has drawn, not only by time: on a busy machine one can take longer than the overlap.
    requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => old.remove(), SWAP_OVERLAP)));
    keepReading(card, before, card.getBoundingClientRect().height);
  };
  const limit = setTimeout(swap, SWAP_LIMIT);
  frame.ccbSizing = (height) => {
    // As tall as it will be while it waits, so it is painted at that size when it shows.
    frame.style.height = `${height}px`;
    settle ??= setTimeout(swap, SWAP_SETTLE);
  };
}

/** The card on screen now shows `drawn.ref`: another version of its draft, or the attached card that took it over. */
function revise(drawn: Drawn, render: Renderer): void {
  // Not drawn yet: its own load reads the latest ref.
  if (drawn.html === undefined) return;
  const ref = drawn.ref;
  const wanted = () => drawn.ref === ref && drawn.card.isConnected;
  const show = (html: string | null | undefined) => {
    if (!wanted()) return;
    // A draft whose turn has just ended: the card is about to go.
    if (html === null && ref.draft) return;
    // A draft of the same page under another id was given other data: its frame holds the old, so it is drawn again.
    if (html !== undefined && (html !== drawn.html || ref.draft && ref.id !== drawn.shownId)) swapDocument(drawn, render, html);
    for (const frame of drawn.card.querySelectorAll<ComponentFrame>(":scope > .component > iframe")) {
      frame.setAttribute("aria-label", ref.title);
      // A kept frame is the new attachment's now: its pin names that id, not the draft's.
      if (!drawn.pinned && html !== undefined) frame.ccbAttachment = { messageId: drawn.messageId, renderId: ref.id };
    }
    dress(drawn, render);
  };
  // A read that only failed for now leaves what is on screen (`undefined`).
  patiently<string | null | undefined>(() => render.read(drawn.botId, drawn.messageId, ref.id), wanted, html => { keep(drawn.botId, drawn.messageId, ref, html ?? null); show(html); },
    error => show(error instanceof TransientRead ? undefined : null));
}

/** Tells a card on screen that its data files changed: the page reads them again without loading again. */
export function htmlDataChanged(card: HTMLElement): void {
  for (const frame of card.querySelectorAll("iframe")) frame.contentWindow?.postMessage({ ccbChanged: true }, "*");
}

/**
 * Chat attachments use the component sandbox without entering the library or a pin toolbar. `pinned`: the copy outside the
 * message list (the ticket pane), which is read at once rather than when it comes near the list, and has its own height.
 * `ticket`: the ticket it is pinned to, whose steps its page may open (`botling.openStep`).
 */
export function htmlRenderCard(botId: string, messageId: string, ref: Ref, pinned = false, ticket?: string): HTMLElement {
  const card = document.createElement("div");
  card.className = "chat-html-render figure figure-wide";
  const named = JSON.stringify([botId, messageId, ref.id]);
  if (ref.slot) slotOf.set(named, ref.slot);
  const slot = slotOf.get(named);
  const key = JSON.stringify([botId, messageId, slot ?? ref.id, ...(pinned ? ["pinned"] : [])]);
  inlineVisualKeys.set(card, key);
  const render = renderer;
  if (!render) { card.textContent = ref.title; return card; }
  const drawn: Drawn = { card, key, botId, messageId, ref, pinned, ...(ticket ? { ticket } : {}) };
  if (slot) {
    // Cards drawn and gone since (another chat, an ended turn) are let go, with their frames and documents.
    for (const [other, gone] of slotted) if (gone.html !== undefined && !gone.card.isConnected) slotted.delete(other);
    const held = slotted.get(key);
    if (!held?.card.isConnected) slotted.set(key, drawn);
    else if (held.ref.id !== ref.id || !!held.ref.draft !== !!ref.draft) {
      held.ref = ref;
      revise(held, render);
    }
  }
  card.style.minHeight = `${rememberedHeight(`${key}/${render.name}`) || (ref.height ?? placeholderHeight)}px`;
  card.setAttribute("aria-busy", "true");
  // A kept chart holds its height and draws without a skeleton, still only once it comes near.
  if (keptDocument(botId, messageId, ref) === null) card.append(plotSkeleton());
  const load = (): void => {
    const wanted = drawn.ref;
    const show = (html: string | null): void => {
      if (drawn.ref !== wanted) return load();
      // This copy is the one on screen (the old row was replaced whole): it holds the slot from now on.
      if (slot && card.isConnected) slotted.set(key, drawn);
      showHtml(drawn, render, html);
      if (pinned && !html) card.dataset.failed = "";
    };
    const held = keptDocument(botId, messageId, wanted);
    // On the page already (`buildNear`, right after a redraw): drawn in that same pass.
    if (held !== null && card.isConnected) return show(held);
    patiently(() => held !== null ? Promise.resolve(held) : render.read(botId, messageId, wanted.id), () => card.isConnected && drawn.ref === wanted,
      html => { keep(botId, messageId, wanted, html); show(html); }, () => show(null));
  };
  // A pinned card is put in the page by its caller, in this same task.
  if (pinned) queueMicrotask(load);
  else if (!whenNear(card, load)) load();
  return card;
}
