import type { PilotEvent, PilotMachineEvent } from "../../contract/pilot";
import type { PilotSocket } from "./socket";

type Connection = {
  client: Pick<PilotSocket, "post" | "asset" | "attachment" | "html" | "subscribe" | "close">;
  ready?: Promise<boolean>;
  stop?: () => Promise<void>;
};

export function pilotConnections(
  open: (machineId: string) => Connection | undefined,
  emit: (event: PilotMachineEvent) => void,
) {
  const connections = new Map<string, Connection & { status?: PilotEvent }>();
  let stopped: Promise<void> | undefined;
  function connect(machineId: string) {
    if (stopped) return;
    const existing = connections.get(machineId);
    if (existing) {
      if (existing.status) emit({ ...existing.status, machineId });
      return;
    }
    const opened = open(machineId);
    if (!opened) { emit({ type: "offline", machineId }); return; }
    const connection: Connection & { status?: PilotEvent } = opened;
    connections.set(machineId, connection);
    const notify = (event: PilotEvent) => {
      if (stopped) return;
      if (event.type === "ready" || event.type === "offline") connection.status = event;
      emit({ ...event, machineId });
    };
    void (connection.ready ?? Promise.resolve(true)).then((ready) => {
      if (stopped) return;
      if (ready) connection.client.subscribe(notify);
      else notify({ type: "offline" });
    });
  }
  return {
    connect,
    get: (machineId: string) => connections.get(machineId)?.client,
    close: () => stopped ??= (async () => {
      const active = [...connections.values()];
      connections.clear();
      const results = await Promise.allSettled(active.map(async ({ client, stop }) => {
        try { client.close(); }
        finally { await stop?.(); }
      }));
      if (results.some(({ status }) => status === "rejected")) throw new Error("Pilot connection cleanup failed.");
    })(),
  };
}
