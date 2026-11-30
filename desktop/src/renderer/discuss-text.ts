// The words of /discuss in the app page (its / row and the leave dialog), in English and Traditional Chinese. Kept here, not in the
// chat page's dictionaries (Web/src/locales), because the app page is the one that runs it (see chrome-text.ts).
import { tIn, type Lang } from "../../../Web/src/i18n";
export interface DiscussWords {
  /** The / row's hint (the row's name is the command, `discuss`). */
  about: string;
  closeTitle: (name: string) => string;
  closeBody: string;
  cancel: string; keep: string; keepTip: string; delete: string; deleteTip: string;
  /** Said when the room is closed but some of its files could not be deleted. */
  notDeleted: string;
}

// The words are in the one dictionary (Web/src/locales, area `shell`, keys `shell.discuss.<name>`); this file only gives them their shape.
const words = (l: Lang): DiscussWords => ({
  about: tIn(l, "shell.discuss.about"),
  closeTitle: (name: string) => tIn(l, "shell.discuss.closeTitle", { name }),
  closeBody: tIn(l, "shell.discuss.closeBody"),
  cancel: tIn(l, "shell.discuss.cancel"),
  keep: tIn(l, "shell.discuss.keep"),
  keepTip: tIn(l, "shell.discuss.keepTip"),
  delete: tIn(l, "shell.discuss.delete"),
  deleteTip: tIn(l, "shell.discuss.deleteTip"),
  notDeleted: tIn(l, "shell.discuss.notDeleted"),
});
const byLang: Partial<Record<Lang, ReturnType<typeof words>>> = {};
export const discussWords = (lang: string | null | undefined): DiscussWords => { const l: Lang = lang === "zh-Hant" ? "zh-Hant" : "en"; return (byLang[l] ??= words(l)); };
