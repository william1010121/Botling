import { post } from "./bridge";
import { componentElement, placeholderHeight, rememberedHeight, whenNear } from "./component-frames";
import { t } from "./i18n";
import { icon, iconButton } from "./inline-card";
import { inlineVisualKeys } from "./inline-visual-frame";
import { createCopyButton } from "./markdown-cards";
import { openReportBox } from "./report-box";
import type { ComponentInfo, MessageView } from "./types";

type ReadHtmlRender = (botId: string, messageId: string, renderId: string) => Promise<string | null>;
let renderer: { name: string; info: ComponentInfo; read: ReadHtmlRender } | undefined;

export function setHtmlRenderCard(name: string, info: ComponentInfo, read: ReadHtmlRender): void {
  renderer = { name, info, read };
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

function showHtml(card: HTMLElement, name: string, info: ComponentInfo, key: string, title: string, html: string | null, bad: (() => HTMLButtonElement) | null, renderId: string): void {
  if (!card.isConnected) return;
  // A failed read must not pin the error frame across streamed redraws. Keep pending and loaded cards stable.
  if (!html) inlineVisualKeys.delete(card);
  const data = JSON.stringify({ title, html });
  const component = componentElement(name, info, data, null, key);
  const frame = component?.querySelector("iframe");
  if (!component || !frame) return;
  frame.setAttribute("aria-label", title);
  // The outer frame starts empty. Reserve space on the card until a real ccb size arrives.
  frame.style.height = "0px";
  const actions = document.createElement("div");
  actions.className = "md-plot-actions";
  if (renderId) actions.append(copyIdButton(renderId));
  if (html) {
    actions.append(iconButton("expand", t("chart.expand"), () => {
      // Separate frames let the larger chart reflow without reloading the inline chart.
      expandHtml(title, () => componentElement(name, info, JSON.stringify({ title, html, expanded: true }), null));
    }));
  }
  const report = component.querySelector(".component-side");
  if (report) actions.append(report);
  if (html && bad) actions.append(bad());
  card.append(component, actions);
}

/** Chat attachments use the component sandbox without entering the library or a pin toolbar. */
export function htmlRenderCard(botId: string, messageId: string, ref: NonNullable<MessageView["htmlRenders"]>[number]): HTMLElement {
  const card = document.createElement("div");
  card.className = "chat-html-render figure figure-wide";
  const key = JSON.stringify([botId, messageId, ref.id]);
  inlineVisualKeys.set(card, key);
  const render = renderer;
  if (!render) { card.textContent = ref.title; return card; }
  const bad = badChart.enabled ? () => chartMenu(card, messageId, ref.id) : null;
  card.style.minHeight = `${rememberedHeight(`${key}/${render.name}`) || (ref.height ?? placeholderHeight)}px`;
  card.setAttribute("aria-busy", "true");
  card.append(plotSkeleton());
  const load = () => {
    const show = (html: string | null) => showHtml(card, render.name, render.info, key, ref.title, html, bad, ref.id);
    void render.read(botId, messageId, ref.id).then(show, () => show(null));
  };
  if (!whenNear(card, load)) load();
  return card;
}
