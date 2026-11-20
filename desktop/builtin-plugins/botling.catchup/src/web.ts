import type { CcbWeb } from "../../../../Web/src/plugins";
import { catchUpRenderer } from "./group";
import { setPage } from "./page";

/**
 * Catch-up's web part: draws the summaries its program part put among the chat's messages (chat
 * extension v2), with the chat's own Markdown and media, and asks the program part to
 * retry one or to summarize a stretch.
 */
export function activate(ccb: CcbWeb): () => void {
  setPage({
    render: (text) => ccb.messages.render(text),
    media: (url, label) => ccb.messages.media(url, label),
    // The stored data only, read only: a card made by a command is drawn from its last output, never runs the command again, and has no Detail to run.
    // The shelf's "See current" (`live`) is the one exception: the user pressed it, so the card draws as in the chat, with its command.
    component: (name, info, display, key, options) => ccb.draw.component({
      // A live card's runs are asked of the app by its real message and place (a made-up key finds no card, and Allow or ↻ would do nothing).
      name, info, key, lazy: false, cardKey: options?.live ? options.live.messageId : key, ...(options?.live ? { index: options.live.index } : {}), ...(options?.size ? { size: options.size } : {}),
      display: options?.live ? display : { ...display, command: null, detail: null, folder: null, card: null },
    }),
    call: (method, params) => ccb.call(method, params),
  });
  return ccb.decorations.register(catchUpRenderer());
}
