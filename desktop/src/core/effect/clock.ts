import * as EffectClock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class Clock extends Context.Service<Clock, {
  readonly currentTimeMillis: Effect.Effect<number>;
}>()("botling/core/Clock") {}

const make = Effect.gen(function* () {
  const clock = yield* EffectClock.Clock;
  return Clock.of({ currentTimeMillis: clock.currentTimeMillis });
});

export const layer = Layer.effect(Clock, make);
