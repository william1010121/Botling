// What the web part borrows from the chat page it runs in (`ccb` at activate; tests set their own): the
// chat's own Markdown, media and component drawing, and its call to this plugin's program part.
import type { ComponentInfo, DisplayView, PinSize } from "../../../../Web/src/types";

export interface Page {
  render(text: string): string;
  media(url: string, label: string): string;
  /**
   * A component drawn from its stored data (never its command), built at once; null when the page cannot draw it.
   * `size`: a size it has a layout for (the card shelf's small tiles). `live`: keep its command, so a command card
   * runs again in its own card (the shelf's "See current"; only the user's press asks for it); it names the message
   * and the place among the message's cards that the app looks the card up by.
   */
  component(name: string, info: ComponentInfo | undefined, display: DisplayView, key: string, options?: { size?: PinSize; live?: { messageId: string; index: number } }): HTMLElement | null;
  call(method: string, params?: unknown): Promise<unknown>;
}

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const page: Page = {
  render: (text) => `<p>${escape(text)}</p>`,
  media: (url, label) => `<img class="media" src="${escape(url)}" alt="${escape(label)}">`,
  component: () => null,
  call: () => Promise.reject(new Error("Not in the chat page.")),
};

export function setPage(next: Partial<Page>): void {
  Object.assign(page, next);
}
