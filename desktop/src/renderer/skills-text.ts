// Settings › Skills' words (the page for the shared list, and the Skills block in a bot's settings), English and Traditional Chinese.
import type { SkillCategory } from "../contract";

type Words = {
  title: string; note: string; unavailable: string; none: string;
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
  views: string; all: string; sharedList: string; search: string; sourceLabel: string; engineLabel: string;
  sources: { all: string; shared: string; plugin: string; special: string; mine: string };
  engines: { all: string; claude: string; codex: string; agy: string };
  count: (shown: number, total: number) => string; legend: string; noMatch: string; clear: string;
  sharedTitle: string; pluginTitle: string; specialTitle: string; mineTitle: (where: string) => string;
  everyBot: string; engineBots: (names: string) => string; botCount: (n: number) => string; noBot: string; loads: (engine: string) => string; doesNotLoad: (engine: string) => string;
  detailWhere: string; detailBots: string; allBots: string;
  reach: { everyone: string; engines: (names: string) => string; bots: (names: string) => string; nobody: (where: string) => string };
  fix: { shared: string; special: string };
};

const en: Words = {
  title: "Skills",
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
    views: "Skills view", all: "All skills", sharedList: "Shared list", search: "Search skills", sourceLabel: "Source", engineLabel: "Engine",
    sources: { all: "All sources", shared: "Shared", plugin: "Plugins", special: "Special", mine: "My folders" },
    engines: { all: "All engines", claude: "Claude", codex: "Codex", agy: "Antigravity" },
    count: (shown, total) => (shown === total ? `${total} skills` : `${shown} of ${total} skills`),
    legend: "A lit engine mark means bots on that engine load the skill; a dim one means they do not.", noMatch: "No skill matches.", clear: "Clear filters",
    sharedTitle: "Shared with every bot · common-skills", pluginTitle: "From plugins", specialTitle: "Special skills · given to chosen bots", mineTitle: (where) => `Your folder · ${where}`,
    everyBot: "Every bot", engineBots: (names) => `${names} bots`, botCount: (n) => `${n} bot${n === 1 ? "" : "s"}`, noBot: "No bot", loads: (engine) => `${engine} loads it`, doesNotLoad: (engine) => `${engine} does not load it`,
    detailWhere: "Where", detailBots: "Bots", allBots: "Every bot",
    reach: {
      everyone: "Every bot has it, on Claude, Codex and Antigravity. Plugin skills follow the plugin’s switch.",
      engines: (names) => `Only ${names} bots read it. The other engines do not have it.`,
      bots: (names) => `Only the bots it was given to have it (${names}), on Claude.`,
      nobody: (where) => `It lives in ${where} only, so no Botling bot loads it.`,
    },
    fix: { shared: "Share it with every bot in the Shared list.", special: "Give it to one bot in that bot’s own settings (Claude)." },
  },
  missing: "not installed", editShared: "Change the shared skills in Settings → Skills", nextStart: "Takes effect at the bot’s next start.", botToggle: (name) => `Give ${name} to this bot`, noneToGive: "No other skills to give.",
};
const zh: Words = {
  title: "技能",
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
    views: "技能檢視", all: "全部技能", sharedList: "共用清單", search: "搜尋技能", sourceLabel: "來源", engineLabel: "引擎",
    sources: { all: "全部來源", shared: "共用", plugin: "外掛", special: "特殊", mine: "我的資料夾" },
    engines: { all: "全部引擎", claude: "Claude", codex: "Codex", agy: "Antigravity" },
    count: (shown, total) => (shown === total ? `${total} 個技能` : `${shown} / ${total} 個技能`),
    legend: "引擎圖示亮起，代表使用該引擎的機器人會載入這個技能；暗的代表不會。", noMatch: "沒有符合的技能。", clear: "清除篩選",
    sharedTitle: "共用給所有機器人 · common-skills", pluginTitle: "外掛帶來的技能", specialTitle: "特殊技能 · 只給指定的機器人", mineTitle: (where) => `你的資料夾 · ${where}`,
    everyBot: "所有機器人", engineBots: (names) => `使用 ${names} 的機器人`, botCount: (n) => `${n} 個機器人`, noBot: "沒有機器人", loads: (engine) => `${engine} 會載入`, doesNotLoad: (engine) => `${engine} 不會載入`,
    detailWhere: "位置", detailBots: "機器人", allBots: "所有機器人",
    reach: {
      everyone: "所有機器人都有，Claude、Codex、Antigravity 皆可使用。外掛技能跟著外掛的開關。",
      engines: (names) => `只有 ${names} 的機器人讀得到，其他引擎沒有。`,
      bots: (names) => `只有被指定的機器人有（${names}），僅限 Claude。`,
      nobody: (where) => `它只存在於 ${where}，所以沒有任何 Botling 機器人會載入它。`,
    },
    fix: { shared: "可在「共用清單」把它共用給所有機器人。", special: "可在某個機器人自己的設定裡把它給那個機器人（Claude）。" },
  },
  missing: "未安裝", editShared: "到「設定 → 技能」修改共用技能", nextStart: "機器人下次啟動時生效。", botToggle: (name) => `把 ${name} 給這個機器人`, noneToGive: "沒有其他技能可以給。",
};
export const skillsWords = (lang: string | null): Words => (lang === "zh-Hant" ? zh : en);
