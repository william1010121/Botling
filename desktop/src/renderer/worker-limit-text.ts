// The Claude worker limit row's words (Settings → Engines → Claude subagents), English and Traditional Chinese.
import { tIn, type Lang } from "../../../Web/src/i18n";

type Words = { label: string; hint: string };

// The words are in the one dictionary (Web/src/locales, area `shell`, keys `shell.workerLimit.<name>`); this file only gives them their shape.
const words = (l: Lang): Words => ({
  label: tIn(l, "shell.workerLimit.label"),
  hint: tIn(l, "shell.workerLimit.hint"),
});
const byLang: Partial<Record<Lang, ReturnType<typeof words>>> = {};
export const workerLimitWords = (lang: string | null): Words => { const l: Lang = lang === "zh-Hant" ? "zh-Hant" : "en"; return (byLang[l] ??= words(l)); };
