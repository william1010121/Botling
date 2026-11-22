// The words of /discuss in the app page (its / row and the leave dialog), in English and Traditional Chinese. Kept here, not in the
// chat page's dictionaries (Web/src/locales), because the app page is the one that runs it (see chrome-text.ts).
export interface DiscussWords {
  /** The / row's hint (the row's name is the command, `discuss`). */
  about: string;
  closeTitle: (name: string) => string;
  closeBody: string;
  cancel: string; keep: string; keepTip: string; delete: string; deleteTip: string;
  /** Said when the room is closed but some of its files could not be deleted. */
  notDeleted: string;
}

const en: DiscussWords = {
  about: "Open a throw-away discussion room (a sub bot); on leaving, you choose to keep or delete its files",
  closeTitle: (name) => `Leave the discussion "${name}"?`,
  closeBody: "Delete its memory, notes, routines, artifacts, attachments and progress files with it, or keep them. The conversation record stays either way.",
  cancel: "Cancel", keep: "Keep and close", keepTip: "Close the room and keep its memory, notes, routines, artifacts, attachments and progress files",
  delete: "Delete and close", deleteTip: "Close the room and delete its memory, notes, routines, artifacts, attachments and progress files; the conversation record stays",
  notDeleted: "The discussion is closed, but some of its files could not be deleted.",
};
const zh: DiscussWords = {
  about: "開一個用完即丟的討論室（子 bot），離開時可選擇保留或刪除它的檔案",
  closeTitle: (name) => `離開討論「${name}」？`,
  closeBody: "它的記憶、筆記、排程、成品、附件和進度檔可以一起刪除，也可以保留。對話紀錄一律保留。",
  cancel: "取消", keep: "保留並關閉", keepTip: "關閉討論室，保留它的記憶、筆記、排程、成品、附件和進度檔",
  delete: "刪除並關閉", deleteTip: "關閉討論室，並刪除它的記憶、筆記、排程、成品、附件和進度檔；對話紀錄仍保留",
  notDeleted: "討論已關閉，但有些檔案沒能刪除。",
};

export const discussWords = (lang: string | null | undefined): DiscussWords => (lang === "zh-Hant" ? zh : en);
