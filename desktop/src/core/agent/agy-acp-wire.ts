import type * as Deferred from "effect/Deferred";

// The ACP wire: the head's tool inventory, the one failure text the bot acts on, and the small readers of untyped frames.
// Explicit inventory prevents new builtins, native delegation and browser agents from appearing. This is the head's; a worker
// in Full permission gets the larger list of agy-worker-policy.ts (`sessionTools`).
export const ACP_TOOLS = ["finish"];
export type Obj = Record<string, any>;
export const obj = (v: unknown): Obj => v && typeof v === "object" && !Array.isArray(v) ? v as Obj : {};
export const str = (v: unknown): string => typeof v === "string" ? v : "";
export const json = (v: unknown): string => typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v);
export type Pending = { method: string; reply: Deferred.Deferred<Obj, Error> };
/**
 * What `session/load` says when the conversation is not in this profile's GEMINI_HOME (ACP error -32002), as the head's
 * failure text. Unlike any other failed resume (auth, a timeout) the conversation can never come back by itself, so the
 * bot may start a new one (`isAgyConversationGone`); every other failure keeps the identity and retries it.
 */
export const AGY_CONVERSATION_GONE = "Antigravity conversation not found in this profile (ACP -32002).";
export const isAgyConversationGone = (failure: string) => failure.includes(AGY_CONVERSATION_GONE);
export const AGY_SIGN_IN_FAILURE = "Antigravity may have refused the sign-in (ACP -32000, auth_required). This can be temporary. "
  + "Wait a minute or two and retry once. If sign-in fails again, ask the user to sign in to Antigravity again.";
