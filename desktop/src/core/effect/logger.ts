import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as EffectLogger from "effect/Logger";
import { logCore } from "../core-log";

function singleLine(line: string): string {
  return line.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (character) =>
    "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"));
}

export class Logger extends Context.Service<Logger, {
  readonly log: (line: string) => Effect.Effect<void>;
}>()("botling/core/Logger") {}

const make = (write: (line: string) => void) => Effect.sync(() => Logger.of({
  log: Effect.fn("Logger.log")(function* (line: string) {
    yield* Effect.sync(() => write(line));
  }),
}));

export function layerWith(writeLine: (line: string) => void) {
  const write = (line: string) => writeLine(singleLine(line));
  return Layer.merge(
    Layer.effect(Logger, make(write)),
    EffectLogger.layer([EffectLogger.map(EffectLogger.formatLogFmt, write)]),
  );
}

export const layer = layerWith(logCore);
