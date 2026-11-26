// Botling 3 wire protocol v1: table-row batches (`rows`) on the wire registry beside `MESSAGES`.
// `decodeFrame` reads `MESSAGES`; `decodeWireFrame` reads both `MESSAGES` and `rows`.
import type { z } from "zod";
import { MESSAGES } from "./messages";
import { Rows } from "./table-rows";

export const M3_MESSAGES = {
  rows: Rows,
} as const;
export type M3MessageType = keyof typeof M3_MESSAGES;
export type M3Message = { [T in M3MessageType]: z.infer<(typeof M3_MESSAGES)[T]> }[M3MessageType];

/** Every message schema of the protocol, by its `t`. */
export const WIRE_MESSAGES = { ...MESSAGES, ...M3_MESSAGES } as const;
export type WireMessageType = keyof typeof WIRE_MESSAGES;
export type WireMessage = { [T in WireMessageType]: z.infer<(typeof WIRE_MESSAGES)[T]> }[WireMessageType];
export type WireMessageOf<T extends WireMessageType> = z.infer<(typeof WIRE_MESSAGES)[T]>;
