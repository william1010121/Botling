// Settings › Skills' words (the page for the shared list, and the Skills block in a bot's settings), English and Traditional Chinese.
import type { SkillCategory } from "../contract";

type Words = {
  title: string; loading: string; note: string; unavailable: string; none: string;
  categories: Record<SkillCategory, string>;
  shared: string; pluginTag: string; pendingTag: string; pendingAdd: string; pendingRemove: string; undo: string;
  sharedToggle: (name: string) => string;
  pendingTitle: string; pendingBody: (add: number, remove: number) => string; runningNow: (names: string) => string; waitingIdle: string;
  applyNow: string; applyWhenIdle: string; applyCancel: string; applyConfirm: string; applying: string; back: string;
  toast: (add: number, remove: number, bots: number) => string; toastFailed: (names: string) => string; dismiss: string;
  botTitle: string; botNote: string; botCount: (n: number, max: number) => string; botFull: string; sharedByAll: string; sharedByAllNone: string;
  lib: LibraryWords;
  missing: string; editShared: string; nextStart: string; botToggle: (name: string) => string; noneToGive: string;
};

type LibraryWords = {
  views: string; all: string; sharedList: string; lead: string; search: string; count: (n: number, shown: number) => string; noMatch: string; sep: string;
  from: { common: string; plugin: (name: string) => string; folder: string };
  matrix: { skill: string; from: string; filter: string; showAll: string; showUsed: string; showUnused: string; yes: string; no: string; unknown: string; codexUnknown: string; given: (names: string) => string };
};

const en: Words = {
  title: "Skills", loading: "Loading skills…",
  note: "The shared skills are in every bot’s skill list. Changing them changes every bot’s prompt, so an edit waits as pending until it can be applied. A skill only one bot needs is given in that bot’s own settings.",
  unavailable: "Skills are not available here.", none: "No skills found. Skills are folders with a SKILL.md in ~/.claude/skills, ~/.agents/skills or the app’s special-skills folder.",
  categories: { browser: "Browser", charts: "Charts & diagrams", cloud: "Cloud & servers", research: "Research", writing: "Writing", media: "Images, audio & files", dev: "Code & development", other: "Other" },
  shared: "Shared with every bot", pluginTag: "Plugin", pendingTag: "Pending", pendingAdd: "Will be shared", pendingRemove: "Will stop being shared", undo: "Undo",
  sharedToggle: (name) => `Share ${name} with every bot`,
  pendingTitle: "Shared list changes are waiting",
  pendingBody: (add, remove) => `${[add ? `${add} to add` : "", remove ? `${remove} to remove` : ""].filter(Boolean).join(", ")}. Applying changes every bot’s skill list, so each bot that is running now loses its prompt cache.`,
  runningNow: (names) => `Running now: ${names}.`, waitingIdle: "It will apply by itself once no bot is running.",
  applyNow: "Apply now", applyWhenIdle: "Apply when idle", applyCancel: "Cancel changes", applyConfirm: "Apply now anyway", applying: "Applying…", back: "Back",
  toast: (add, remove, bots) => `Shared list applied (${[add ? `+${add}` : "", remove ? `−${remove}` : ""].filter(Boolean).join(" ") || "no change"}). ${bots} bot${bots === 1 ? "" : "s"} will use it from their next start.`,
  toastFailed: (names) => `Could not apply: ${names}.`, dismiss: "Dismiss",
  botTitle: "Skills", botNote: "Special skills only this bot has, besides the shared ones. They are the last lines of its instructions, so the rest of its prompt stays cached. Read at the bot’s next start.",
  botCount: (n, max) => `${n} of ${max}`, botFull: "This bot has the most special skills it can have.", sharedByAll: "Every bot has", sharedByAllNone: "No shared skills yet.",
  lib: {
    views: "Skills view", all: "All skills", sharedList: "Sharing", lead: "Skills are how-to guides for bots. A check shows what each engine can load at next start. Claude loads personal skills only through Botling sharing or per-bot settings.",
    search: "Search skills", count: (n, shown) => (n === shown ? `${n} skills` : `${shown} of ${n} skills`), noMatch: "No skill matches.", sep: ", ",
    from: { common: "Shared in Botling", plugin: (name) => `Plugin · ${name}`, folder: "Botling’s special-skills folder" },
    matrix: { skill: "Skill", from: "From", filter: "Show", showAll: "All skills", showUsed: "Used by some bot", showUnused: "Used by no bot", yes: "Can use it", no: "Cannot use it", unknown: "Availability unknown", codexUnknown: "Codex availability could not be checked.", given: (names) => `Claude · ${names}` },
  },
  missing: "not installed", editShared: "Change the shared skills in Settings → Skills", nextStart: "Takes effect at the bot’s next start.", botToggle: (name) => `Give ${name} to this bot`, noneToGive: "No other skills to give.",
};
const zh: Words = {
  title: "技能", loading: "正在讀取技能…",
  note: "共用技能會出現在每個機器人的技能清單中。修改共用清單會改變每個機器人的提示詞，所以修改會先標示為「待套用」，等到可以套用時才生效。只有某個機器人需要的技能，請在該機器人自己的設定中給它。",
  unavailable: "這裡無法使用技能。", none: "找不到技能。技能是含有 SKILL.md 的資料夾，放在 ~/.claude/skills、~/.agents/skills 或應用程式的 special-skills 資料夾。",
  categories: { browser: "瀏覽器", charts: "圖表與流程圖", cloud: "雲端與伺服器", research: "研究", writing: "寫作", media: "圖片、音訊與檔案", dev: "程式與開發", other: "其他" },
  shared: "共用給所有機器人", pluginTag: "外掛", pendingTag: "待套用", pendingAdd: "將加入共用", pendingRemove: "將不再共用", undo: "復原",
  sharedToggle: (name) => `把 ${name} 共用給所有機器人`,
  pendingTitle: "共用清單有待套用的修改",
  pendingBody: (add, remove) => `${[add ? `${add} 個要加入` : "", remove ? `${remove} 個要移除` : ""].filter(Boolean).join("，")}。套用後每個機器人的技能清單都會改變，正在執行的機器人會失去提示詞快取。`,
  runningNow: (names) => `目前正在執行：${names}。`, waitingIdle: "等到沒有機器人在執行時，會自動套用。",
  applyNow: "立即套用", applyWhenIdle: "閒置時套用", applyCancel: "取消修改", applyConfirm: "仍然立即套用", applying: "套用中…", back: "返回",
  toast: (add, remove, bots) => `共用清單已套用（${[add ? `+${add}` : "", remove ? `−${remove}` : ""].filter(Boolean).join(" ") || "沒有變動"}）。${bots} 個機器人會從下次啟動起使用。`,
  toastFailed: (names) => `無法套用：${names}。`, dismiss: "關閉",
  botTitle: "技能", botNote: "只有這個機器人擁有的特殊技能，另外還有共用技能。它們放在指示的最後幾行，所以其餘的提示詞仍保持快取。機器人下次啟動時讀取。",
  botCount: (n, max) => `${n} / ${max}`, botFull: "這個機器人的特殊技能已達上限。", sharedByAll: "所有機器人都有", sharedByAllNone: "尚無共用技能。",
  lib: {
    views: "技能檢視", all: "全部技能", sharedList: "共用設定", lead: "技能是機器人的做事說明書。打勾表示引擎下次啟動時可以載入。Claude 的個人技能須透過 Botling 共用或指定給個別機器人。",
    search: "搜尋技能", count: (n, shown) => (n === shown ? `共 ${n} 個技能` : `${shown} / ${n} 個技能`), noMatch: "沒有符合的技能。", sep: "、",
    from: { common: "Botling 共用", plugin: (name) => `外掛 · ${name}`, folder: "Botling 的特殊技能資料夾" },
    matrix: { skill: "技能", from: "來自", filter: "顯示", showAll: "全部技能", showUsed: "有機器人用的", showUnused: "沒有機器人用的", yes: "可以用", no: "不能用", unknown: "可用狀態未確認", codexUnknown: "目前無法確認 Codex 可以載入哪些技能。", given: (names) => `Claude · ${names}` },
  },
  missing: "未安裝", editShared: "到「設定 → 技能」修改共用技能", nextStart: "機器人下次啟動時生效。", botToggle: (name) => `把 ${name} 給這個機器人`, noneToGive: "沒有其他技能可以給。",
};
export const skillsWords = (lang: string | null): Words => (lang === "zh-Hant" ? zh : en);
