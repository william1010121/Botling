// The words of the compact chrome (the thin title strip, the title bar, the bot card, the quick settings popover and the sidebar's bottom row),
// in English and Traditional Chinese. The words are in the one dictionary (area `shell` of Web/src/locales); this file gives them their shape.
import { tIn, type Lang } from "../../../Web/src/i18n";
export interface ChromeWords {
  waitingOnYou: string; running: (n: number) => string; failed: string; unread: (n: number) => string;
  add: string; addProject: string; newBot: string; newBotHint: string; plugins: string; settings: string; quickSettings: string; search: string;
  terminal: string; browser: string; routines: string; engines: string; subBots: string; workersToday: string; botCard: string;
  chatStyle: string; bubble: string; board: string; appearance: string; dark: string; light: string; system: string;
  titleBar: string; titleAuto: string; titleAlways: string; moreSwitches: string; allSettings: string;
  now: string; doing: string; nothingUnderWay: string; results: string; waiting: string; pinPanel: string; unpinPanel: string; botSettings: string; fullBotSettings: string;
}

// The words are in the one dictionary (Web/src/locales, area `shell`, keys `shell.chrome.<name>`); this file only gives them their shape.
const words = (l: Lang): ChromeWords => ({
  waitingOnYou: tIn(l, "shell.chrome.waitingOnYou"),
  running: (n: number) => tIn(l, "shell.chrome.running", { n }),
  failed: tIn(l, "shell.chrome.failed"),
  unread: (n: number) => tIn(l, "shell.chrome.unread", { n }),
  add: tIn(l, "shell.chrome.add"),
  addProject: tIn(l, "shell.chrome.addProject"),
  newBot: tIn(l, "shell.chrome.newBot"),
  newBotHint: tIn(l, "shell.chrome.newBotHint"),
  plugins: tIn(l, "shell.chrome.plugins"),
  settings: tIn(l, "shell.chrome.settings"),
  quickSettings: tIn(l, "shell.chrome.quickSettings"),
  search: tIn(l, "shell.chrome.search"),
  terminal: tIn(l, "shell.chrome.terminal"),
  browser: tIn(l, "shell.chrome.browser"),
  routines: tIn(l, "shell.chrome.routines"),
  engines: tIn(l, "shell.chrome.engines"),
  subBots: tIn(l, "shell.chrome.subBots"),
  workersToday: tIn(l, "shell.chrome.workersToday"),
  botCard: tIn(l, "shell.chrome.botCard"),
  chatStyle: tIn(l, "shell.chrome.chatStyle"),
  bubble: tIn(l, "shell.chrome.bubble"),
  board: tIn(l, "shell.chrome.board"),
  appearance: tIn(l, "shell.chrome.appearance"),
  dark: tIn(l, "shell.chrome.dark"),
  light: tIn(l, "shell.chrome.light"),
  system: tIn(l, "shell.chrome.system"),
  titleBar: tIn(l, "shell.chrome.titleBar"),
  titleAuto: tIn(l, "shell.chrome.titleAuto"),
  titleAlways: tIn(l, "shell.chrome.titleAlways"),
  moreSwitches: tIn(l, "shell.chrome.moreSwitches"),
  allSettings: tIn(l, "shell.chrome.allSettings"),
  now: tIn(l, "shell.chrome.now"),
  doing: tIn(l, "shell.chrome.doing"),
  nothingUnderWay: tIn(l, "shell.chrome.nothingUnderWay"),
  results: tIn(l, "shell.chrome.results"),
  waiting: tIn(l, "shell.chrome.waiting"),
  pinPanel: tIn(l, "shell.chrome.pinPanel"),
  unpinPanel: tIn(l, "shell.chrome.unpinPanel"),
  botSettings: tIn(l, "shell.chrome.botSettings"),
  fullBotSettings: tIn(l, "shell.chrome.fullBotSettings"),
});
const byLang: Partial<Record<Lang, ReturnType<typeof words>>> = {};
export const chromeWords = (lang: string | null | undefined): ChromeWords => { const l: Lang = lang === "zh-Hant" ? "zh-Hant" : "en"; return (byLang[l] ??= words(l)); };
