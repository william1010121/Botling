// Settings › Skills' words (the page for the shared list, and the Skills block in a bot's settings), English and Traditional Chinese.
import type { SkillCategory } from "../contract";
import { tIn, type Lang } from "../../../Web/src/i18n";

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

// The words are in the one dictionary (Web/src/locales, area `shell`, keys `shell.skills.<name>`); this file only gives them their shape.
const words = (l: Lang): Words => ({
  title: tIn(l, "shell.skills.title"),
  loading: tIn(l, "shell.skills.loading"),
  note: tIn(l, "shell.skills.note"),
  unavailable: tIn(l, "shell.skills.unavailable"),
  none: tIn(l, "shell.skills.none"),
  categories: {
    browser: tIn(l, "shell.skills.categories.browser"),
    charts: tIn(l, "shell.skills.categories.charts"),
    cloud: tIn(l, "shell.skills.categories.cloud"),
    research: tIn(l, "shell.skills.categories.research"),
    writing: tIn(l, "shell.skills.categories.writing"),
    media: tIn(l, "shell.skills.categories.media"),
    dev: tIn(l, "shell.skills.categories.dev"),
    other: tIn(l, "shell.skills.categories.other"),
  },
  shared: tIn(l, "shell.skills.shared"),
  pluginTag: tIn(l, "shell.skills.pluginTag"),
  pendingTag: tIn(l, "shell.skills.pendingTag"),
  pendingAdd: tIn(l, "shell.skills.pendingAdd"),
  pendingRemove: tIn(l, "shell.skills.pendingRemove"),
  undo: tIn(l, "shell.skills.undo"),
  sharedToggle: (name: string) => tIn(l, "shell.skills.sharedToggle", { name }),
  pendingTitle: tIn(l, "shell.skills.pendingTitle"),
  pendingBody: (add: number, remove: number) => tIn(l, "shell.skills.pendingBody", { parts: [add ? tIn(l, "shell.skills.pendingBodyToAdd", { n: add }) : "", remove ? tIn(l, "shell.skills.pendingBodyToRemove", { n: remove }) : ""].filter(Boolean).join(tIn(l, "shell.skills.pendingBodySep")) }),
  runningNow: (names: string) => tIn(l, "shell.skills.runningNow", { names }),
  waitingIdle: tIn(l, "shell.skills.waitingIdle"),
  applyNow: tIn(l, "shell.skills.applyNow"),
  applyWhenIdle: tIn(l, "shell.skills.applyWhenIdle"),
  applyCancel: tIn(l, "shell.skills.applyCancel"),
  applyConfirm: tIn(l, "shell.skills.applyConfirm"),
  applying: tIn(l, "shell.skills.applying"),
  back: tIn(l, "shell.skills.back"),
  toast: (add: number, remove: number, bots: number) => tIn(l, "shell.skills.toast", { parts: [add ? `+${add}` : "", remove ? `−${remove}` : ""].filter(Boolean).join(" ") || tIn(l, "shell.skills.toastNoChange"), bots, n: bots }),
  toastFailed: (names: string) => tIn(l, "shell.skills.toastFailed", { names }),
  dismiss: tIn(l, "shell.skills.dismiss"),
  botTitle: tIn(l, "shell.skills.botTitle"),
  botNote: tIn(l, "shell.skills.botNote"),
  botCount: (n: number, max: number) => tIn(l, "shell.skills.botCount", { n, max }),
  botFull: tIn(l, "shell.skills.botFull"),
  sharedByAll: tIn(l, "shell.skills.sharedByAll"),
  sharedByAllNone: tIn(l, "shell.skills.sharedByAllNone"),
  lib: {
    views: tIn(l, "shell.skills.lib.views"),
    all: tIn(l, "shell.skills.lib.all"),
    sharedList: tIn(l, "shell.skills.lib.sharedList"),
    lead: tIn(l, "shell.skills.lib.lead"),
    search: tIn(l, "shell.skills.lib.search"),
    count: (n: number, shown: number) => (n === shown ? tIn(l, "shell.skills.lib.count", { n }) : tIn(l, "shell.skills.lib.countSome", { shown, n })),
    noMatch: tIn(l, "shell.skills.lib.noMatch"),
    sep: tIn(l, "shell.skills.lib.sep"),
    from: {
      common: tIn(l, "shell.skills.lib.from.common"),
      plugin: (name: string) => tIn(l, "shell.skills.lib.from.plugin", { name }),
      folder: tIn(l, "shell.skills.lib.from.folder"),
    },
    matrix: {
      skill: tIn(l, "shell.skills.lib.matrix.skill"),
      from: tIn(l, "shell.skills.lib.matrix.from"),
      filter: tIn(l, "shell.skills.lib.matrix.filter"),
      showAll: tIn(l, "shell.skills.lib.matrix.showAll"),
      showUsed: tIn(l, "shell.skills.lib.matrix.showUsed"),
      showUnused: tIn(l, "shell.skills.lib.matrix.showUnused"),
      yes: tIn(l, "shell.skills.lib.matrix.yes"),
      no: tIn(l, "shell.skills.lib.matrix.no"),
      unknown: tIn(l, "shell.skills.lib.matrix.unknown"),
      codexUnknown: tIn(l, "shell.skills.lib.matrix.codexUnknown"),
      given: (names: string) => tIn(l, "shell.skills.lib.matrix.given", { names }),
    },
  },
  missing: tIn(l, "shell.skills.missing"),
  editShared: tIn(l, "shell.skills.editShared"),
  nextStart: tIn(l, "shell.skills.nextStart"),
  botToggle: (name: string) => tIn(l, "shell.skills.botToggle", { name }),
  noneToGive: tIn(l, "shell.skills.noneToGive"),
});
const byLang: Partial<Record<Lang, ReturnType<typeof words>>> = {};
export const skillsWords = (lang: string | null): Words => { const l: Lang = lang === "zh-Hant" ? "zh-Hant" : "en"; return (byLang[l] ??= words(l)); };
