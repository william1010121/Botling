import { createAppFrameGuard, type AppFrameEvent } from "../../main/commands/origin";
import { pilotOrigin, isPilotPage } from "../../contract/pilot-wire";
import { pilotMachineRequest, pilotPostRequest, type PilotInput, type PilotMachines, type PilotResult, type PilotShellNotice } from "../../contract/pilot";

export function pilotIpc(contentsId: number, host: {
  post(machineId: string, input: PilotInput): Promise<PilotResult>;
  connect(machineId: string): void;
  inventory: PilotMachines;
  updates?: {
    reloadUi(): void;
    shellMounted?(): void;
    shellNotice?(): PilotShellNotice | undefined;
    restartCore(authorized: () => boolean): Promise<void>;
    close(): Promise<void>;
    relaunch(): void;
    exit(code: number): void;
  };
}) {
  const isOwner = createAppFrameGuard({ appContents: new Set([contentsId]), appOrigin: pilotOrigin, note: () => {} });
  const allowed = (event: AppFrameEvent) => isOwner(event) && isPilotPage(event.senderFrame?.url);
  const known = (id: string) => host.inventory.machines.some((machine) => machine.id === id);
  const updates = host.updates;
  function requireUpdate(event: AppFrameEvent) {
    if (!allowed(event) || !updates) throw new Error("Pilot update is unavailable.");
    return updates;
  }
  let coreRestart: Promise<void> | undefined;
  let appRestart: Promise<void> | undefined;
  return {
    reloadUi(event: AppFrameEvent): void {
      if (appRestart || coreRestart) throw new Error("Pilot is restarting.");
      requireUpdate(event).reloadUi();
    },
    async restartCore(event: AppFrameEvent): Promise<void> {
      if (appRestart) throw new Error("Pilot is restarting.");
      const update = requireUpdate(event);
      coreRestart ??= update.restartCore(() => allowed(event) && !appRestart)
        .finally(() => { coreRestart = undefined; });
      await coreRestart;
    },
    async restartApp(event: AppFrameEvent): Promise<void> {
      const update = requireUpdate(event);
      appRestart ??= (async () => {
        await update.close();
        requireUpdate(event);
        update.relaunch();
        update.exit(0);
      })().catch((error: unknown) => {
        appRestart = undefined;
        throw error;
      });
      await appRestart;
    },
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
    shellMounted(event: AppFrameEvent): void {
      if (!allowed(event)) throw new Error("Pilot renderer is unavailable.");
      updates?.shellMounted?.();
    },
    machines(event: AppFrameEvent): PilotMachines {
      if (!allowed(event)) throw new Error("Pilot renderer is unavailable.");
      const shellNotice = updates?.shellNotice?.();
      return shellNotice ? { ...host.inventory, shellNotice } : host.inventory;
    },
  };
}
