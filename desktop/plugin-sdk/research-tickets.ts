import type { BotlingApi } from "./host";
import type { TicketDeliveryStatus, TicketWorkerCapacity } from "../src/contract/research-tickets";

export type { TicketWorkerCapacity };
/** The chat cards' defaults a report card starts from, and the width the app previews a chat card at. */
export { HTML_RENDER_BASE_STYLE } from "../src/contract/html-render-style";
export { HTML_PREVIEW_WIDTH } from "../src/contract/html-render";

/** Private host extension for the shipped research tickets plugin. */
export type ResearchTicketsApi = BotlingApi & {
  tickets: {
    workerCapacity(bot: string): Promise<TicketWorkerCapacity>;
    deliver(bot: string, text: string, context: string, requestId: string, retry: boolean): Promise<TicketDeliveryStatus>;
  };
};
