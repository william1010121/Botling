import { z } from "zod";

export const NOTE_PLUGIN = "botling.note";
export const NOTE_BOT_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const NOTE_ASSET_NAME = /^(?=.{1,201}$)[A-Za-z0-9][A-Za-z0-9._-]*\.(?:png|jpe?g|gif|webp|svg)$/i;
export const NOTE_FRAME_BYTES = 16 * 1024 * 1024;

// 4,000 quote characters with Markdown prefixes on each line, a 4,000-character question,
// a 400-character anchor and the Note's own instructions fit even in the multiline case.
export const NOTE_ASK_MAX = 16_384;
export const NOTE_ASK_PREFIX = /^〔Note 旁註 c-\d{4,}(?: · 追問)?〕/;

export const noteEvent = z.union([
  z.strictObject({ botId: z.string().regex(NOTE_BOT_ID), mtime: z.number().finite().nullable() }),
  z.strictObject({ botId: z.string().regex(NOTE_BOT_ID), file: z.string().max(4096), reason: z.string().max(2000) }),
]);
export type NoteEvent = z.infer<typeof noteEvent>;
export type NoteRequest = { id: string; method: string; input: object };
