// The ApprovalSheet's words (a card's command waiting for your OK), English and Traditional Chinese.
import { tIn, type Lang } from "../../../Web/src/i18n";

type Words = { title: string; line: (card: string) => string; detailLine: string; remembered: string; cancel: string; allow: string; refused: string; failed: (why: string) => string };

// The words are in the one dictionary (Web/src/locales, area `shell`, keys `shell.approval.<name>`); this file only gives them their shape.
const words = (l: Lang): Words => ({
  title: tIn(l, "shell.approval.title"),
  line: (card: string) => tIn(l, "shell.approval.line", { card }),
  detailLine: tIn(l, "shell.approval.detailLine"),
  remembered: tIn(l, "shell.approval.remembered"),
  cancel: tIn(l, "shell.approval.cancel"),
  allow: tIn(l, "shell.approval.allow"),
  refused: tIn(l, "shell.approval.refused"),
  failed: (why: string) => tIn(l, "shell.approval.failed", { why }),
});
const byLang: Partial<Record<Lang, ReturnType<typeof words>>> = {};
export const approvalWords = (lang: string | null | undefined): Words => { const l: Lang = lang === "zh-Hant" ? "zh-Hant" : "en"; return (byLang[l] ??= words(l)); };
