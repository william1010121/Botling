// The words of the compact chrome (the thin title strip, the title bar, the bot card, the quick settings popover and the sidebar's bottom row),
// in English and Traditional Chinese. Kept here, not in the chat page's dictionaries (Web/src/locales), because the chat is another part's.
export interface ChromeWords {
  waitingOnYou: string; running: (n: number) => string; failed: string; unread: (n: number) => string;
  add: string; addProject: string; newBot: string; newBotHint: string; plugins: string; settings: string; quickSettings: string; search: string;
  terminal: string; browser: string; routines: string; engines: string; subBots: string; workersToday: string; botCard: string;
  chatStyle: string; bubble: string; board: string; appearance: string; dark: string; light: string; system: string;
  titleBar: string; titleAuto: string; titleAlways: string; moreSwitches: string; allSettings: string;
  now: string; doing: string; nothingUnderWay: string; results: string; waiting: string; pinPanel: string; unpinPanel: string; botSettings: string; fullBotSettings: string;
}

const en: ChromeWords = {
  waitingOnYou: "Waiting on you", running: (n) => `${n} worker${n === 1 ? "" : "s"} running`, failed: "Failed", unread: (n) => `${n} unread`,
  add: "New", addProject: "Add project", newBot: "New bot", newBotHint: "A bot of its own, with its own memory and routines (a morning news bot, say)",
  plugins: "Plugins", settings: "Settings", quickSettings: "Quick settings", search: "Search bots",
  terminal: "Terminal", browser: "Browser", routines: "Routines", engines: "Engines", subBots: "Sub bots", workersToday: "Workers", botCard: "Bot card",
  chatStyle: "Chat style", bubble: "Bubble", board: "Board", appearance: "Appearance", dark: "Dark", light: "Light", system: "System",
  titleBar: "Title bar", titleAuto: "Auto-hide", titleAlways: "Always shown", moreSwitches: "More switches…", allSettings: "All settings",
  now: "Now", doing: "Doing", nothingUnderWay: "Nothing under way", results: "Results", waiting: "Waiting on you", pinPanel: "Pin as right panel", unpinPanel: "Unpin the right panel",
  botSettings: "Bot settings", fullBotSettings: "Full bot settings…",
};
const zh: ChromeWords = {
  waitingOnYou: "等你回答", running: (n) => `${n} worker 執行中`, failed: "Failed", unread: (n) => `${n} 未讀`,
  add: "新增", addProject: "新增專案", newBot: "新增 Bot", newBotHint: "有自己記憶與排程的 bot（例如晨間新聞 bot）",
  plugins: "外掛", settings: "設定", quickSettings: "快速設定", search: "搜尋 bot",
  terminal: "終端機", browser: "瀏覽器", routines: "排程", engines: "引擎", subBots: "子 bot", workersToday: "Workers", botCard: "Bot 卡",
  chatStyle: "聊天樣式", bubble: "泡泡", board: "白板", appearance: "外觀", dark: "深色", light: "淺色", system: "跟隨系統",
  titleBar: "標題列", titleAuto: "自動隱藏", titleAlways: "一直顯示", moreSwitches: "其他開關…", allSettings: "所有設定",
  now: "現在", doing: "進行中", nothingUnderWay: "目前沒有進行中的事", results: "結果", waiting: "等你回答", pinPanel: "釘成右側欄", unpinPanel: "取消釘選右側欄",
  botSettings: "Bot 設定", fullBotSettings: "完整 bot 設定…",
};

export const chromeWords = (lang: string | null | undefined): ChromeWords => (lang === "zh-Hant" ? zh : en);
