import { createAppFrameGuard, type AppFrameEvent } from "../../main/commands/origin";
import { pilotOrigin, isPilotPage } from "../../contract/pilot-wire";
import { pilotMachineRequest, pilotPostRequest, type PilotInput, type PilotMachines, type PilotResult } from "../../contract/pilot";

export function pilotIpc(contentsId: number, host: {
  post(machineId: string, input: PilotInput): Promise<PilotResult>;
  connect(machineId: string): void;
  inventory: PilotMachines;
}) {
  const isOwner = createAppFrameGuard({ appContents: new Set([contentsId]), appOrigin: pilotOrigin, note: () => {} });
  const allowed = (event: AppFrameEvent) => isOwner(event) && isPilotPage(event.senderFrame?.url);
  const known = (id: string) => host.inventory.machines.some((machine) => machine.id === id);
  return {
    async post(event: AppFrameEvent, body: unknown): Promise<PilotResult> {
      if (!allowed(event)) return { ok: false, status: 403 };
      const request = pilotPostRequest.safeParse(body);
      if (!request.success) return { ok: false, status: 400 };
      const { machineId, input } = request.data;
      return known(machineId) ? host.post(machineId, input) : { ok: false, status: 404 };
    },
    connect(event: AppFrameEvent, body: unknown): void {
      if (!allowed(event)) throw new Error("Pilot renderer is unavailable.");
      const request = pilotMachineRequest.safeParse(body);
      if (!request.success || !known(request.data.machineId)) throw new Error("Invalid Pilot machine.");
      host.connect(request.data.machineId);
    },
    machines(event: AppFrameEvent): PilotMachines {
      if (!allowed(event)) throw new Error("Pilot renderer is unavailable.");
      return host.inventory;
    },
  };
}
