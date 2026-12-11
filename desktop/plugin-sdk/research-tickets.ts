import type { BotlingApi } from "./host";
import type { TicketDeliveryStatus } from "../src/contract/research-tickets";

/** Private host extension for the shipped research tickets plugin. */
export type ResearchTicketsApi = BotlingApi & {
  tickets: {
    deliver(bot: string, text: string, context: string, requestId: string, retry: boolean): Promise<TicketDeliveryStatus>;
  };
};
