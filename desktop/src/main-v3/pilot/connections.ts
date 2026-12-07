import type { PilotEvent, PilotMachineEvent } from "../../contract/pilot";
import type { PilotSocket } from "./socket";

type RestartSignals = { subscribe: () => void; offline: () => void };

type Connection = {
  client: Pick<PilotSocket, "post" | "asset" | "attachment" | "html" | "subscribe" | "close">;
  ready?: Promise<boolean>;
  failure?: () => string | undefined;
  stop?: () => Promise<void>;
  restart?: (authorized: () => boolean, signals?: RestartSignals) => Promise<void>;
};

type Sidecar = {
  ready: Promise<boolean>;
  listening?: Promise<boolean>;
  stop: () => Promise<void>;
  failure?: () => string | undefined;
};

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
    ...(sidecar.failure && { ready: sidecar.listening ?? sidecar.ready, failure: () => sidecar.failure?.() }),
    stop: () => {
      closing = true;
      return retire();
    },
    restart: (authorized, signals) => restarting ??= (async () => {
      await retire();
      if (closing || !authorized()) throw new Error("Pilot core restart is unavailable.");
      const replacement = sidecar = start();
      retiring = undefined;
      const ready = await replacement.ready;
      if (closing) throw new Error("Pilot core could not restart.");
      if (!ready) {
        const reason = replacement.failure?.();
        if (!reason && replacement.failure) void replacement.listening?.then((late) => {
          if (closing || sidecar !== replacement) return;
          if (late) signals?.subscribe();
          else signals?.offline();
        });
        throw new Error(reason ?? "Pilot core could not restart.");
      }
      signals?.subscribe();
      if (!await client.reconnect() || closing) throw new Error("Pilot core did not reconnect.");
    })().catch((error: unknown) => {
      if (sidecar.failure?.()) signals?.offline();
      throw error;
    }).finally(() => { restarting = undefined; }),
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
    // A connection that was disconnected (or replaced by a new one of the same machine) tells nothing more.
    const current = () => !closed && connections.get(machineId) === connection;
    const notify = (event: PilotEvent) => {
      if (!current()) return;
      if (event.type === "offline") {
        const reason = connection.failure?.();
        if (reason) event = { type: "offline", reason };
      }
      if (event.type === "ready" || event.type === "offline") connection.status = event;
      emit({ ...event, machineId });
    };
    let subscribed = false;
    const subscribe = () => {
      if (subscribed || !current()) return;
      subscribed = true;
      connection.client.subscribe(notify);
    };
    const restart = connection.restart;
    if (restart) connection.restart = (authorized) => restart(authorized, {
      subscribe, offline: () => notify({ type: "offline" }),
    });
    void (connection.ready ?? Promise.resolve(true)).then((ready) => {
      if (ready) subscribe();
      else notify({ type: "offline" });
    });
  }
  /**
   * Closes one machine's connection (its client and its SSH tunnel) and forgets it: connecting the machine again opens a new
   * one. The local machine is not disconnected here (its sidecar is the window's own, closed with the pool).
   */
  function disconnect(machineId: string): Promise<void> {
    const connection = connections.get(machineId);
    if (closed || machineId === "local" || !connection) return Promise.resolve();
    connections.delete(machineId);
    const cleanups: (() => void | Promise<void>)[] = [() => connection.client.close()];
    if (connection.stop) cleanups.push(connection.stop);
    // Kept until done, so `close()` still waits for (and retries) one that failed.
    for (const cleanup of cleanups) pendingCleanup.add(cleanup);
    return Promise.allSettled(cleanups.map(async (cleanup) => {
      await cleanup();
      pendingCleanup.delete(cleanup);
    })).then((results) => {
      if (results.some((result) => result.status === "rejected")) throw new Error("Pilot connection cleanup failed.");
    });
  }
  return {
    connect,
    disconnect,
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
