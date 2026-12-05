import { createAppFrameGuard, type AppFrameEvent } from "../../main/commands/origin";
import { pilotOrigin, isPilotPage } from "../../contract/pilot-wire";
import type { PilotResult } from "../../contract/pilot";
import type { PilotSocket } from "./socket";

export function pilotIpc(
  contentsId: number, socket: Pick<PilotSocket, "post">, connect: () => void,
) {
  const isOwner = createAppFrameGuard({ appContents: new Set([contentsId]), appOrigin: pilotOrigin, note: () => {} });
  const allowed = (event: AppFrameEvent) => isOwner(event) && isPilotPage(event.senderFrame?.url);
  return {
    post(event: AppFrameEvent, body: unknown): Promise<PilotResult> {
      return allowed(event) ? socket.post(body) : Promise.resolve({ ok: false, status: 403 });
    },
    connect(event: AppFrameEvent): void {
      if (!allowed(event)) throw new Error("Pilot renderer is unavailable.");
      connect();
    },
  };
}
