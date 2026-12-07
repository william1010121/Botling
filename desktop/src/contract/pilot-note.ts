import { z } from "zod";

export const NOTE_PLUGIN = "botling.note";
export const NOTE_BOT_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const NOTE_ASSET_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}\.(?:png|jpe?g|gif|webp|svg)$/i;
export const NOTE_FRAME_BYTES = 4 * 1024 * 1024;

export const noteEvent = z.union([
  z.strictObject({ botId: z.string().regex(NOTE_BOT_ID), mtime: z.number().finite().nullable() }),
  z.strictObject({ botId: z.string().regex(NOTE_BOT_ID), file: z.string().max(4096), reason: z.string().max(2000) }),
]);
export type NoteEvent = z.infer<typeof noteEvent>;
export type NoteRequest = { id: string; method: string; input: object };
