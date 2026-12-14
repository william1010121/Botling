import type { storage as en } from "../en/storage";
import type { Word } from "../en";

/** The chat page's words in Traditional Chinese, area `storage`: the keys of `../en/storage.ts`. */
export const storage: Record<keyof typeof en, Word> = {
  // The Storage tab (desktop StorageTab.tsx)
  "storage.tab": "檔案庫",
  // The Resource dispatch tab (desktop DispatchTab.tsx), right of Storage
  "dispatch.tab": "資源調度",
  "storage.search": "搜尋檔名…",
  "storage.add": "加入檔案",
  "storage.sortLabel": "排序",
  "storage.sort.date": "最近",
  "storage.sort.name": "名稱",
  "storage.sort.size": "大小",
  "storage.sort.type": "類型",
  "storage.filter.all": "全部",
  "storage.filter.bot": "只看 {name} 的",
  "storage.filter.added": "你加入的",
  "storage.filter.image": "圖片",
  "storage.filter.pdf": "PDF",
  "storage.filter.doc": "文件",
  "storage.col.name": "名稱",
  "storage.col.source": "來源",
  "storage.col.size": "大小",
  "storage.col.date": "日期",
  "storage.fromYou": "你",
  "storage.missing": "已移動或刪除",
  "storage.empty": "還沒有檔案。{name} 準備的報告、PDF、圖片會自動出現在這裡；也可以從 Finder 或聊天把檔案拖進來。",
  "storage.noMatch": "沒有符合的檔案。",
  "storage.hint": "從 Finder 或聊天把檔案拖到這裡就會加入（不複製，記住原位置）　·　{n} 個檔案，共 {size}",
  "storage.dragHint": "按住任一列，就能直接拖到右邊網頁的上傳欄位",
  "storage.open": "預覽",
  "storage.reveal": "在 Finder 顯示",
  "storage.copyPath": "複製路徑",
  "storage.remove": "從檔案庫移除",
  "storage.removeNote": "原檔案不會被刪除。",
  "storage.ownNote": "這是 {name} 自己的檔案，不會在這裡刪除（真的要刪請到 Finder）。",
  "storage.more": "更多",
  "storage.dropHere": "放開以加入檔案庫",
};
