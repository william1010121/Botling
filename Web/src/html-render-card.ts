import { componentElement, placeholderHeight, whenNear } from "./component-frames";
import { inlineVisualKeys } from "./inline-visual-frame";
import type { ComponentInfo } from "./types";

type ReadHtmlRender = (botId: string, messageId: string, renderId: string) => Promise<string | null>;
let renderer: { name: string; info: ComponentInfo; read: ReadHtmlRender } | undefined;

export function setHtmlRenderCard(name: string, info: ComponentInfo, read: ReadHtmlRender): void {
  renderer = { name, info, read };
}

/** Chat attachments use the component sandbox without entering the library or a pin toolbar. */
export function htmlRenderCard(botId: string, messageId: string, ref: { id: string; title: string }): HTMLElement {
  const card = document.createElement("div");
  card.className = "chat-html-render figure figure-wide";
  card.style.minHeight = `${placeholderHeight}px`;
  const key = JSON.stringify([botId, messageId, ref.id]);
  inlineVisualKeys.set(card, key);
  const render = renderer;
  if (!render) { card.textContent = ref.title; card.style.minHeight = ""; return card; }
  const load = () => {
    void render.read(botId, messageId, ref.id).then(html => {
      if (!card.isConnected) return;
      card.style.minHeight = "";
      const data = JSON.stringify(html === null ? { title: ref.title } : { title: ref.title, html });
      const component = componentElement(render.name, render.info, data, null, key);
      if (component) card.replaceChildren(component);
    });
  };
  if (!whenNear(card, load)) load();
  return card;
}
