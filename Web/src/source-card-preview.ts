import { post } from "./bridge";
import { componentElement, parseSize } from "./components";
import { refreshIcon } from "./component-live";
import { t } from "./i18n";
import type { ChatState, PinSize } from "./types";

export interface SourceCard {
  botId: string;
  messageId: string;
  index: number;
  size?: PinSize;
  /** Include the host's own button to request the current command result. */
  showCurrent?: boolean;
}

export function sourceCardPreview({ botId, messageId, index, size, showCurrent }: SourceCard, current: () => ChatState | null): HTMLElement | null {
  if (!Number.isSafeInteger(index) || index < 0) return null;
  const resolve = () => {
    const chat = current();
    if (!chat || chat.botID !== botId) return null;
    const message = chat.messages.find(row => row.id === messageId);
    if (!message || message.role !== "bot") return null;
    const display = message.displays?.[index] ?? (index === 0 && message.displays == null ? message.display : null);
    if (!display || display.status === "empty" || !Object.hasOwn(chat.components, display.name)) return null;
    return { display, info: chat.components[display.name] };
  };
  const source = resolve();
  if (!source) return null;
  const { display, info } = source;
  const element = componentElement(display.name, info, display.data, null, undefined, display.images, null, typeof size === "string" ? parseSize(size) ?? undefined : undefined);
  if (element && showCurrent === true && display.command) {
    const { id, name, command, folder, detail } = display;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "command-refresh";
    button.setAttribute("aria-label", t("command.runAgainLabel"));
    button.title = t("command.runAgain");
    button.innerHTML = refreshIcon;
    button.disabled = display.status === "running";
    button.addEventListener("click", event => {
      const latest = resolve()?.display;
      if (!event.isTrusted || button.disabled || !button.isConnected || !element.contains(button) ||
          !latest || latest.status === "running" || latest.id !== id || latest.name !== name ||
          latest.command !== command || latest.folder !== folder || latest.detail !== detail) return;
      button.disabled = true;
      post({ type: "componentCommand", messageID: messageId, index, command, folder: folder ?? "", ...(detail ? { detail } : {}), force: true });
    });
    element.append(button);
  }
  return element;
}
