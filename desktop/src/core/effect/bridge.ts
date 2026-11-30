import * as Effect from "effect/Effect";
import { runPromise, type AppServices } from "./runtime";

export { fromPromise } from "./from-promise";

/** Expose an Effect service operation with the same arguments and a Promise result. */
export function toPromise<Args extends unknown[], A, E>(operation: (...args: Args) => Effect.Effect<A, E, AppServices>) {
  return (...args: Args): Promise<A> => runPromise(Effect.suspend(() => operation(...args)));
}
