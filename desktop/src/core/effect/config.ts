import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class Config extends Context.Service<Config, {
  readonly getEnv: (key: string) => Effect.Effect<string | undefined>;
}>()("botling/core/Config") {}

const make = (env: NodeJS.ProcessEnv) => Effect.sync(() => Config.of({
  getEnv: Effect.fn("Config.getEnv")(function* (key: string) {
    return Object.hasOwn(env, key) ? env[key] : undefined;
  }),
}));

export const layerWith = (env: NodeJS.ProcessEnv) => Layer.effect(Config, make(env));
export const layer = layerWith(process.env);
