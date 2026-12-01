import * as Layer from "effect/Layer";
import * as EffectLogger from "effect/Logger";
import { logCore } from "../core-log";

function singleLine(line: string): string {
  return line.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (character) =>
    "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"));
}

/** Route Effect's own log output (`Effect.log*` and runtime-internal messages) to a one-line sink. */
export function layerWith(writeLine: (line: string) => void): Layer.Layer<never> {
  const write = (line: string) => writeLine(singleLine(line));
  return EffectLogger.layer([EffectLogger.map(EffectLogger.formatLogFmt, write)]);
}

export const layer = layerWith(logCore);
