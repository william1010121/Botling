// The answer a contract command gets from the Core v5 adapter (`commands.ts`, `routines.ts`): a result, or a wire error
// with its text clipped to the contract's limit. A Core v5 HTTP status becomes the nearest contract error code.
import type { WireError } from "../../contract";

export type Answer = { ok: true; result: unknown } | { ok: false; error: WireError };

export const ok = (result: unknown): Answer => ({ ok: true, result });
export const fail = (code: WireError["code"], message: string): Answer => ({ ok: false, error: { code, message: message.slice(0, 2_000) } });

export function statusError(status: number, what: string): Answer {
  const code = status === 400 || status === 413 ? "bad_request" : status === 403 ? "forbidden" : status === 404 ? "not_found"
    : status === 409 ? "conflict" : status === 503 ? "core_unavailable" : "internal";
  return fail(code, `${what}: Core v5 answered ${status}.`);
}

export const isAnswer = (value: unknown): value is Answer => typeof value === "object" && value !== null && "ok" in value;

/** Text Core v5's SQLite cannot keep (a NUL or a lone surrogate). */
export const SQLITE_UNSAFE = /[\u0000\uD800-\uDFFF]/u;

/** The bot's track, or `not_found` naming it. */
export function trackOr<T>(botId: string, host: { track(botId: string): T | undefined }): T | Answer {
  return host.track(botId) ?? fail("not_found", `No bot ${JSON.stringify(botId)} on Core v5.`);
}
