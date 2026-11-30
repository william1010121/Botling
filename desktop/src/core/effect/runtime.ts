import type * as Effect from "effect/Effect";
import type { Clock } from "./clock";
import type { Config } from "./config";
import type { FileSystem } from "./file-system";
import type { Logger } from "./logger";

export type AppServices = Clock | Config | FileSystem | Logger;

let loading: Promise<typeof import("./app-live")> | undefined;

export async function getAppRuntime() {
  const attempt = loading ??= import("./app-live");
  try {
    return (await attempt).appRuntime;
  } catch (error) {
    if (loading === attempt) loading = undefined;
    throw error;
  }
}

/** Invoke from a legacy Promise boundary. Effect v4 rejects with the failure value. */
export async function runPromise<A, E>(effect: Effect.Effect<A, E, AppServices>, options?: Effect.RunOptions): Promise<A> {
  return (await getAppRuntime()).runPromise(effect, options);
}

/** The entry point can close a started runtime without loading Effect on the unused path. */
export async function disposeAppRuntime(): Promise<void> {
  if (loading) await (await loading).appRuntime.dispose();
}
