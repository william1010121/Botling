import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";

/** Run a Vitest assertion's program with its own fully supplied layer and scope. */
export function runTestEffect<A, E, R, LayerError>(
  effect: Effect.Effect<A, E, R>,
  layer: Layer.Layer<R, LayerError>,
): Promise<A> {
  return Effect.runPromise(Effect.provide(effect, layer));
}
