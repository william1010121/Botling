import { Unsub, type MessageOf } from "./messages";

/**
 * The unsubscribe message through the one validator for wire messages (Zod). Same accepted and refused inputs as
 * `MESSAGES.unsub`; `undefined` means the usual malformed refusal built by `frame.ts`.
 *
 * `frame.ts` parses again with Zod after `undefined`, so this returns `undefined` without parsing for any value
 * that is not plain JSON data (other prototype, symbol keys, inherited enumerable keys, accessors). That keeps an
 * accessor read exactly once, by that single Zod parse. Once `frame.ts` stops calling this first, the guard goes too.
 */
export function decodeUnsub(value: object): MessageOf<"unsub"> | undefined {
  if (Object.getPrototypeOf(value) !== Object.prototype || Object.getOwnPropertySymbols(value).length > 0) return undefined;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) return undefined;
  }
  if (Object.values(Object.getOwnPropertyDescriptors(value)).some((property) => !Object.hasOwn(property, "value"))) return undefined;
  const result = Unsub.safeParse(value);
  return result.success ? result.data : undefined;
}
