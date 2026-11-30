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
  views: string; all: string; sharedList: string; lead: string; search: string; count: (n: number, shown: number) => string; noMatch: string; sep: string;
  from: { common: string; plugin: (name: string) => string; folder: string; mine: (where: string) => string };
  who: { everyone: string; engineBots: (engine: string) => string; bots: (names: string) => string; nobody: string };
  groups: { allTitle: string; allNote: string; someTitle: string; someNote: string; noneTitle: string; noneNote: string; show: (n: number) => string; hide: string };
  matrix: { skill: string; from: string; filter: string; showAll: string; showUsed: string; showUnused: string; yes: string; no: string; given: (names: string) => string };
  byEngine: { pick: string; lead: (engine: string, n: number) => string; none: string };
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
    views: "Skills view", all: "All skills", sharedList: "Sharing", lead: "A skill is a how-to guide a bot can use. This page lists every skill found on your computer, where it comes from, and which bots can use it.",
    search: "Search skills", count: (n, shown) => (n === shown ? `${n} skills` : `${shown} of ${n} skills`), noMatch: "No skill matches.", sep: ", ",
    from: { common: "Built into Botling", plugin: (name) => `Plugin · ${name}`, folder: "Botling’s special-skills folder", mine: (where) => `Installed by you · ${where}` },
    who: { everyone: "Every bot", engineBots: (engine) => `Every bot that runs on ${engine}`, bots: (names) => `Only ${names}`, nobody: "No bot uses it yet" },
    groups: { allTitle: "Every bot can use these", allNote: "Bots on Claude, Codex and Antigravity all have them.", someTitle: "Only some bots can use these", someNote: "Only the bots you picked, or only bots on one engine.",
      noneTitle: "No bot uses these yet", noneNote: "They only sit in your own folders; Botling’s bots do not load them by themselves. To let a bot use one, give it in that bot’s own settings.", show: (n) => `Show ${n}`, hide: "Hide" },
    matrix: { skill: "Skill", from: "From", filter: "Show", showAll: "All skills", showUsed: "Used by some bot", showUnused: "Used by no bot", yes: "Can use it", no: "Cannot use it", given: (names) => `Given to ${names}` },
    byEngine: { pick: "Engine", lead: (engine, n) => `Bots on ${engine} can use ${n} skills right now.`, none: "No skill for this engine." },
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
    views: "技能檢視", all: "全部技能", sharedList: "共用設定", lead: "技能是機器人可以使用的「做事說明書」。這裡列出你電腦上找得到的所有技能、它們從哪裡來，以及哪些機器人用得到。",
    search: "搜尋技能", count: (n, shown) => (n === shown ? `共 ${n} 個技能` : `${shown} / ${n} 個技能`), noMatch: "沒有符合的技能。", sep: "、",
    from: { common: "Botling 內建", plugin: (name) => `外掛 · ${name}`, folder: "Botling 的特殊技能資料夾", mine: (where) => `你自己裝的 · ${where}` },
    who: { everyone: "所有機器人", engineBots: (engine) => `所有使用 ${engine} 的機器人`, bots: (names) => `只有 ${names}`, nobody: "目前沒有機器人用" },
    groups: { allTitle: "所有機器人都能用", allNote: "Claude、Codex、Antigravity 的機器人都有這些技能。", someTitle: "只有部分機器人能用", someNote: "只有你指定的機器人，或只有某一個引擎的機器人才有。",
      noneTitle: "目前沒有機器人用", noneNote: "它們只放在你自己的資料夾裡，Botling 的機器人不會自動載入。想讓某個機器人用，到那個機器人自己的設定裡指定給它。", show: (n) => `顯示 ${n} 個`, hide: "收起" },
    matrix: { skill: "技能", from: "來自", filter: "顯示", showAll: "全部技能", showUsed: "有機器人用的", showUnused: "沒有機器人用的", yes: "可以用", no: "不能用", given: (names) => `指定給：${names}` },
    byEngine: { pick: "引擎", lead: (engine, n) => `使用 ${engine} 的機器人，目前可以用 ${n} 個技能。`, none: "這個引擎沒有技能。" },
  },
  missing: "未安裝", editShared: "到「設定 → 技能」修改共用技能", nextStart: "機器人下次啟動時生效。", botToggle: (name) => `把 ${name} 給這個機器人`, noneToGive: "沒有其他技能可以給。",
};
export const skillsWords = (lang: string | null): Words => (lang === "zh-Hant" ? zh : en);
