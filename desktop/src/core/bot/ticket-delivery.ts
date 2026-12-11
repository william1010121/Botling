import { lstatSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { TicketRequestId } from "../../contract/research-tickets";
import { stateFile } from "../state-file";
import { withFileLock } from "../durable/atomic";

const receipt = z.enum(["sent", "failed", "uncertain"]).nullable();

/** The durable dispatch fence lives in the bot's app data and holds no ticket text. */
export function ticketDelivery(storeDir: string, id: string) {
  const path = join(storeDir, `ticket-${TicketRequestId.parse(id)}.json`);
  const file = stateFile({
    path, schema: receipt, maxBytes: 32, onCorrupt: "fallback",
    fallback: () => lstatSync(path, { throwIfNoEntry: false }) ? "uncertain" as const : null,
  });
  return {
    read: () => file.read(),
    beforeSend: () => withFileLock(path, () => {
      const status = file.read();
      if (status === "sent" || status === "uncertain") throw new Error("This ticket already reached the dispatch boundary.");
      file.write("uncertain");
    }),
    sendRejected: () => withFileLock(path, () => {
      if (file.read() === "uncertain") file.write("failed");
    }),
    onDelivery: (delivered: boolean) => withFileLock(path, () => {
      if (delivered) file.write("sent");
      else if (file.read() === null) file.write("failed");
    }),
  };
}
