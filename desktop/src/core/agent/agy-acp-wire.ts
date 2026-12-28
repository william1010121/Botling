import type * as Deferred from "effect/Deferred";

// The ACP wire: the head's tool inventory, the one failure text the bot acts on, and the small readers of untyped frames.
// Explicit inventory prevents new builtins, native delegation and browser agents from appearing. This is the head's; a worker
// in Full permission gets the larger list of agy-worker-policy.ts (`sessionTools`).
export const ACP_TOOLS = ["finish"];
export type Obj = Record<string, any>;
export const obj = (v: unknown): Obj => v && typeof v === "object" && !Array.isArray(v) ? v as Obj : {};
export const str = (v: unknown): string => typeof v === "string" ? v : "";
export const json = (v: unknown): string => typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v);
/**
 * What an approval card calls an action no rule may cover (`AgyMcpBridge.ruleTool`), by ACP's kind for it ("execute", "other")
 * or its tool. No "Always allow" entry reads like this, so none ever answers it: such an action is asked about each time.
 */
export const agyUnnamedAction = (kind: string): string => `Antigravity action${kind ? ` (${kind})` : ""}`;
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
const AGY_UNSUPPORTED_EN = "This Antigravity (agy) version is not supported";
const AGY_UNSUPPORTED_ZH = "Botling 不支援這個 Antigravity (agy) 版本";
/** The refusal of a server Botling will not use, in the app's language. */
export const agyUnsupportedFailure = (found: string, language?: string) => language === "zh-Hant"
  ? `${AGY_UNSUPPORTED_ZH}：偵測到 ${found}。可用的是 1.5 以上的 1.x 版。這不是配額或登入問題；訊息沒有送出。`
  : `${AGY_UNSUPPORTED_EN}: found ${found}. Botling works with 1.x from 1.5 on. This is not a quota or sign-in problem; nothing was sent.`;
export const isAgyUnsupported = (failure: string) => failure.startsWith(AGY_UNSUPPORTED_EN) || failure.startsWith(AGY_UNSUPPORTED_ZH);
