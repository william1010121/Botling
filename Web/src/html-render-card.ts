import { componentElement, placeholderHeight, rememberedHeight, whenNear } from "./component-frames";
import { t } from "./i18n";
import { iconButton } from "./inline-card";
import { inlineVisualKeys } from "./inline-visual-frame";
import type { ComponentInfo, MessageView } from "./types";

type ReadHtmlRender = (botId: string, messageId: string, renderId: string) => Promise<string | null>;
let renderer: { name: string; info: ComponentInfo; read: ReadHtmlRender } | undefined;

export function setHtmlRenderCard(name: string, info: ComponentInfo, read: ReadHtmlRender): void {
  renderer = { name, info, read };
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

function showHtml(card: HTMLElement, name: string, info: ComponentInfo, key: string, title: string, html: string | null): void {
  if (!card.isConnected) return;
  const data = JSON.stringify({ title, html });
  const component = componentElement(name, info, data, null, key);
  const frame = component?.querySelector("iframe");
  if (!component || !frame) return;
  frame.setAttribute("aria-label", title);
  // The outer frame starts empty. Reserve space on the card until a real ccb size arrives.
  frame.style.height = "0px";
  const actions = document.createElement("div");
  actions.className = "md-plot-actions";
  if (html) {
    actions.append(iconButton("expand", t("chart.expand"), () => {
      // Separate frames let the larger chart reflow without reloading the inline chart.
      expandHtml(title, () => componentElement(name, info, JSON.stringify({ title, html, expanded: true }), null));
    }));
  }
  const report = component.querySelector(".component-side");
  if (report) actions.append(report);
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
  card.style.minHeight = `${rememberedHeight(`${key}/${render.name}`) || (ref.height ?? placeholderHeight)}px`;
  card.setAttribute("aria-busy", "true");
  card.append(plotSkeleton());
  const load = () => {
    const show = (html: string | null) => showHtml(card, render.name, render.info, key, ref.title, html);
    void render.read(botId, messageId, ref.id).then(show, () => show(null));
  };
  if (!whenNear(card, load)) load();
  return card;
}
