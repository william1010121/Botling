// Limits of remote v1 that the page needs as values: no imports, so the page bundles nothing else of the desktop app.

/** Longest message a device may send, to an agent that says `longSend` in `ready`. */
export const MAX_SEND_CHARS = 50_000;
/** Longest message an agent without `longSend` takes, and the longest words that answer a choice. */
export const SHORT_SEND_CHARS = 8_000;
/**
 * Most bytes a message's words may take as JSON. The agent hands a message to botlingd in one frame (256 KiB,
 * protocol/frame.ts), with what goes beside the words. Chinese takes 3 bytes a character, a quote or a newline 2, so
 * 50,000 of any ordinary text fits; control characters take 6.
 */
export const MAX_SEND_BYTES = 240 * 1024;
/** The UTF-8 bytes of the words as they travel in JSON. */
export const sendBytes = (text: string): number => new TextEncoder().encode(JSON.stringify(text)).length;
