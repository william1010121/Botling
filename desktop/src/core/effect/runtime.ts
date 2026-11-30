import { Clock, Config, FileSystem, Logger, ClockLive, FileSystemLive, configLayer, loggerLayer } from "./services";
import { Cause, Effect, Exit, Layer, ManagedRuntime, Runtime } from "effect";

export type AppServices = Clock | Config | FileSystem | Logger;

export const AppLive = Layer.mergeAll(ClockLive, configLayer(), loggerLayer(), FileSystemLive);
export const appRuntime = ManagedRuntime.make(AppLive);

/** Keep ordinary failures as the original rejection value for existing Promise callers. */
export async function runPromise<A, E>(effect: Effect.Effect<A, E, AppServices>, options?: { readonly signal?: AbortSignal }): Promise<A> {
  const exit = await appRuntime.runPromiseExit(effect, options);
  if (Exit.isSuccess(exit)) return exit.value;
  if (Cause.isFailType(exit.cause)) throw exit.cause.error;
  throw Runtime.makeFiberFailure(exit.cause);
}
