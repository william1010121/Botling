import type { BotlingApi } from "./host";
import type { TicketDeliveryStatus, TicketWorkerCapacity } from "../src/contract/research-tickets";

export type { TicketWorkerCapacity };

/** Private host extension for the shipped research tickets plugin. */
export type ResearchTicketsApi = BotlingApi & {
  tickets: {
    workerCapacity(bot: string): Promise<TicketWorkerCapacity>;
    deliver(bot: string, text: string, context: string, requestId: string, retry: boolean): Promise<TicketDeliveryStatus>;
  };
};
