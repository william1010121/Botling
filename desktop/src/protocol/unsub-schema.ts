import type { MessageOf } from "./messages";
import { STREAM_ID_MAX_LENGTH, STREAM_ID_PATTERN } from "./stream-id-constraints";

function makeDecoder() {
  // A synchronous require lets the bundle defer loading Effect until an unsubscribe.
  const Schema = require("effect/Schema") as typeof import("effect/Schema");
  const Unsub = Schema.Struct({
    t: Schema.Literal("unsub"),
    stream: Schema.String.check(Schema.isMaxLength(STREAM_ID_MAX_LENGTH), Schema.isPattern(STREAM_ID_PATTERN)),
  });
  return Schema.decodeUnknownResult(Unsub, { onExcessProperty: "error" });
}

let decode: ReturnType<typeof makeDecoder> | undefined;

export function decodeUnsub(value: object): MessageOf<"unsub"> | undefined {
  // The public object APIs also accept non-JSON inputs. Leave their prototype,
  // symbol and accessor handling to the existing Zod parser.
  if (Object.getPrototypeOf(value) !== Object.prototype || Object.getOwnPropertySymbols(value).length > 0) return undefined;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) return undefined;
  }
  if (Object.values(Object.getOwnPropertyDescriptors(value)).some((property) => !Object.hasOwn(property, "value"))) return undefined;
  const result = (decode ??= makeDecoder())(value);
  return result._tag === "Success" ? result.success : undefined;
}
