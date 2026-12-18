// The chat page's input-method checks (Web/src/ime.ts), for a plugin's own input boxes: Return that commits a Zhuyin or
// Pinyin candidate (also the one WebKit sends just after `compositionend`) must never send, save or choose.
export { isComposingEnter, isComposingKey, isSendEnter } from "../../Web/src/ime";
