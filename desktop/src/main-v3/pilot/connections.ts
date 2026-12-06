import type { PilotEvent, PilotMachineEvent } from "../../contract/pilot";
import type { PilotSocket } from "./socket";

type Connection = {
  client: Pick<PilotSocket, "post" | "asset" | "attachment" | "html" | "subscribe" | "close">;
  ready?: Promise<boolean>;
  stop?: () => Promise<void>;
  restart?: (authorized: () => boolean) => Promise<void>;
};

type Sidecar = { ready: Promise<boolean>; stop: () => Promise<void> };

export function localPilotConnection(client: Connection["client"] & Pick<PilotSocket, "reconnect">, start: () => Sidecar): Connection {
  let sidecar = start();
  let closing = false;
  let retiring: Promise<void> | undefined;
  let restarting: Promise<void> | undefined;
  const retire = () => retiring ??= sidecar.stop().catch((error: unknown) => {
    retiring = undefined;
    throw error;
  });
  return {
    client,
    stop: () => {
      closing = true;
      return retire();
    },
    restart: (authorized) => restarting ??= (async () => {
      await retire();
      if (closing || !authorized()) throw new Error("Pilot core restart is unavailable.");
      sidecar = start();
      retiring = undefined;
      if (!await sidecar.ready || closing) throw new Error("Pilot core could not restart.");
      if (!await client.reconnect() || closing) throw new Error("Pilot core did not reconnect.");
    })().finally(() => { restarting = undefined; }),
  };
}

export function pilotConnections(
  open: (machineId: string) => Connection | undefined,
  emit: (event: PilotMachineEvent) => void,
) {
  const connections = new Map<string, Connection & { status?: PilotEvent }>();
  const pendingCleanup = new Set<() => void | Promise<void>>();
  let closed = false;
  let closing: Promise<void> | undefined;
  function connect(machineId: string) {
    if (closed) return;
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
      if (closed) return;
      if (event.type === "ready" || event.type === "offline") connection.status = event;
      emit({ ...event, machineId });
    };
    void (connection.ready ?? Promise.resolve(true)).then((ready) => {
      if (closed) return;
      if (ready) connection.client.subscribe(notify);
      else notify({ type: "offline" });
    });
  }
  return {
    connect,
    restartLocalSidecar(authorized: () => boolean) {
      const restart = connections.get("local")?.restart;
      if (closed || !restart) throw new Error("No app-managed local Pilot core is available.");
      return restart(authorized);
    },
    get: (machineId: string) => connections.get(machineId)?.client,
    close: () => closing ??= (async () => {
      if (!closed) {
        closed = true;
        for (const { client, stop } of connections.values()) {
          pendingCleanup.add(() => client.close());
          if (stop) pendingCleanup.add(() => stop());
        }
        connections.clear();
      }
      await Promise.allSettled([...pendingCleanup].map(async (cleanup) => {
        await cleanup();
        pendingCleanup.delete(cleanup);
      }));
      if (pendingCleanup.size > 0) throw new Error("Pilot connection cleanup failed.");
    })().catch((error: unknown) => {
      closing = undefined;
      throw error;
    }),
  };
}
