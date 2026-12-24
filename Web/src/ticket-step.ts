import { post } from "./bridge";

/**
 * Opens one step of a ticket in the small report floating over the window (the app page's TicketReport). `step` is a merged
 * part's id, or the ticket's own id for its conclusion. The one way in: the ticket pane's report icon and the evolution chart.
 * Call it from the user's own click (shim.ts).
 */
export const openTicketStep = (ticket: string, step: string): void => post({ type: "openTicketStep", ticket, step });

type PinnedTickets = (messageId: string, renderId: string) => string | undefined;
let pinned: PinnedTickets = () => undefined;
/** The ticket pane says which ticket a chat attachment is pinned to (tickets.ts). */
export const setPinnedTickets = (find: PinnedTickets): void => { pinned = find; };
export const ticketPinnedTo: PinnedTickets = (messageId, renderId) => pinned(messageId, renderId);
