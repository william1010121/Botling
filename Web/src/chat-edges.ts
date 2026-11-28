// The chat owns both positions. A web extension mounts its own content once per chat,
// then updates it in place so ordinary state changes preserve focus and selection.
import { post } from "./bridge";
import { language } from "./i18n";
import type { ChatState } from "./types";

export type ChatEdge = "aboveMessages" | "aboveComposer";
export interface EdgeInstance {
  update?(data: unknown, lang: ReturnType<typeof language>): void;
  dispose?(): void;
}
export interface ChatEdgeSpec {
  edge: ChatEdge;
  mount(root: HTMLElement, context: { botId: string; signal: AbortSignal }): EdgeInstance;
}

/** On its own button a plugin can declare data-open-bot and optionally data-open-message.
 * Only a real click on that button in the current mount goes to the existing navigation handler. */
export function chatEdge(name: string, slot: HTMLElement, spec: ChatEdgeSpec, current: () => ChatState | null, focus: () => void) {
  const place = document.createComment(name);
  slot.append(place);
  let active: { botId: string; subagent?: string; root: HTMLElement; events: AbortController; instance?: EdgeInstance } | undefined;
  let disposed = false;
  const clear = () => {
    const old = active;
    active = undefined;
    if (!old) return;
    const restore = old.root.contains(document.activeElement);
    old.events.abort();
    try { old.instance?.dispose?.(); }
    finally {
      old.root.remove();
      if (restore && document.activeElement === document.body) focus();
    }
  };
  return {
    update(state: ChatState) {
      if (disposed) return;
      if (!active || active.botId !== state.botID || active.subagent !== state.subagent?.id) {
        clear();
        const root = document.createElement("div");
        root.dataset.chatEdge = name;
        const events = new AbortController();
        const botId = state.botID;
        const subagent = state.subagent?.id;
        active = { root, events, botId, subagent };
        place.before(root);
        root.addEventListener("click", event => {
          const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[data-open-bot]") : null;
          const destination = button?.dataset.openBot;
          const message = button?.dataset.openMessage;
          const chat = current();
          if (!event.isTrusted || !button || button.disabled || !root.contains(button) || root.parentNode !== slot ||
              chat?.botID !== botId || chat.subagent?.id !== subagent || !destination || destination.length > 200 ||
              (message !== undefined && (!message || message.length > 200))) return;
          post({ type: "openChat", sourceChat: { botId, subagentId: subagent ?? null }, botID: destination, ...(message ? { messageID: message } : {}) });
        }, { signal: events.signal });
        active.instance = spec.mount(root, { botId, signal: events.signal });
      }
      const data = state.pluginData;
      active.instance?.update?.(data && Object.hasOwn(data, name) ? structuredClone(data[name]) : undefined, language());
    },
    dispose() { disposed = true; place.remove(); clear(); },
  };
}
