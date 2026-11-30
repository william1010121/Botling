import { Unsub, type MessageOf } from "./messages";

/**
 * The unsubscribe message through the one validator for wire messages (Zod). Same accepted and refused inputs as
 * `MESSAGES.unsub`; `undefined` means the usual malformed refusal built by `frame.ts`.
 */
export function decodeUnsub(value: object): MessageOf<"unsub"> | undefined {
  const result = Unsub.safeParse(value);
  return result.success ? result.data : undefined;
}
