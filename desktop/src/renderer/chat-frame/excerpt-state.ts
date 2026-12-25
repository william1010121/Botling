import type { MessageView } from "../../contract";
import type { PaneCard, TicketsView } from "../../contract/tickets";
import type { ChatState } from "../../../../Web/src/types";

/** The chart pinned to `ticket`, the one thing of ticket mode the excerpt page is told: its nodes switch the window's step.
 * As in the chat, a render pinned on two tickets opens nothing. */
export function excerptChart(cards: readonly PaneCard[], tickets: TicketsView | undefined, ticket: string): ChatState["excerptChart"] {
  const card = cards.find(candidate => candidate.key === ticket);
  if (!card || cards.some(other => other.key !== ticket && other.messageId === card.messageId && other.renderId === card.renderId
    && tickets?.items.some(item => item.id === other.key))) return undefined;
  return { ticket, messageId: card.messageId, renderId: card.renderId };
}

/** The page's state for a few lines shown to read: each reply under its time (`stampOf`: the page's own `stamp`), nothing to type into or press on. */
export function excerptState(state: ChatState, lines: readonly MessageView[], stampOf: (messages: MessageView[], index: number, now: Date) => string | null,
  chart?: ChatState["excerptChart"], now = new Date()): ChatState {
  return {
    ...state, excerpt: true, excerptChart: chart, working: false, ticketMode: false, tickets: undefined, pluginData: null, decorations: [], feedback: false, badChart: false,
    handoffs: null, rounds: null, liveRuns: [], callIns: [], answeringIn: null, waitingForWorkers: false, waits: undefined,
    messages: state.messages.map(message => {
      const line = lines.find(candidate => candidate.id === message.id);
      return { ...message, stamp: message.role === "bot" && line ? stampOf([line], 0, now) : null, open: false, choices: null, openable: false };
    }),
  };
}
