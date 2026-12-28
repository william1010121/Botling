// The sidebar's Update button and Settings → Updates: what they show for a newer release (main's UpdateView plus what
// this window is doing: a download under way, a failed step) or for a developer build whose install card waits. Pure, so
// the transitions are tested without a window.
import type { OldServiceView, UpdateView } from "../contract";
import type { DevInstallView, DevInstallWarning } from "../contract/dev-install";

export type UpdateEntry =
  | { kind: "none" }
  | { kind: "available"; version: string }
  /** A .deb: a press opens the release's download page. */
  | { kind: "page"; version: string }
  | { kind: "downloading"; version: string; percent: number | null }
  | { kind: "ready"; version: string }
  | { kind: "error"; version: string; message: string; retry: "download" | "restart" | "install" | "open" }
  | { kind: "build"; version: string; cardId: string }
  | { kind: "updating"; version: string }
  /** The window is on `version`, the background service still on an older one. */
  | { kind: "service"; version: string };

export interface UpdateLocal { downloading: boolean; error: string | null; failedStep: "download" | "restart" | "open" | null }

export function updateEntry(view: UpdateView | null, local: UpdateLocal): UpdateEntry {
  // Nothing where the check is off, there is nothing newer, or this install cannot update itself (a development run, and
  // an older main that does not say which way it updates).
  const page = view?.updateBy === "page";
  if (!view || !view.enabled || !view.newer || (view.installError && !page)) return { kind: "none" };
  const version = view.newer.version;
  const ready = view.readyVersion === version;
  if (local.error && local.failedStep) return { kind: "error", version, message: local.error, retry: local.failedStep };
  if (page) return { kind: "page", version };
  if (ready) return { kind: "ready", version };
  // A download main reports is one too: another press started it, or this window was reloaded.
  if (local.downloading || typeof view.downloadPercent === "number") return { kind: "downloading", version, percent: view.downloadPercent ?? null };
  return { kind: "available", version };
}

/**
 * The one entry the button shows. An install or release restart under way comes first. A waiting developer build comes
 * before a release, except while a release is being downloaded or has just failed (that stays on screen until it is through).
 * `restarting`: the release version this window asked to restart into.
 */
export function combinedEntry(release: UpdateEntry, dev: DevInstallView | null, devError: string | null, restarting: string | null = null, now = Date.now()): UpdateEntry {
  if (dev?.installing && now < dev.installing.until) return { kind: "updating", version: dev.installing.version };
  if (restarting !== null) return { kind: "updating", version: restarting };
  const pending = dev?.pending;
  if (!pending || release.kind === "downloading" || release.kind === "error") return release;
  if (devError) return { kind: "error", version: pending.version, message: devError, retry: "install" };
  return { kind: "build", version: pending.version, cardId: pending.cardId };
}

/** An older background service shows where nothing else about updates does; a release or a build restarts it anyway. */
export function withService(entry: UpdateEntry, view: UpdateView | null): UpdateEntry {
  return entry.kind === "none" && view?.oldService ? { kind: "service", version: view.current } : entry;
}

/** What the older service is doing: the lines of the question and of Settings' status. */
export function serviceLines(lang: string | null | undefined, service: OldServiceView): string[] {
  const words = updateWords(lang);
  const { work } = service;
  return [
    words.stillOld(service.version),
    ...(!work ? [words.unseen] : [
      ...(work.bots > 0 ? [words.turns(work.bots)] : []),
      ...(work.workers > 0 ? [words.workers(work.workers)] : []),
      ...(work.commands > 0 ? [words.commands(work.commands)] : []),
      ...(work.updates ? [words.updates(work.updates)] : []),
    ]),
    ...(service.error ? [words.stepFailed.restart(service.error)] : service.auto && work ? [words.byItself] : []),
  ];
}

/** Whether a press that restarts has to say first what it interrupts or what the build's card warns of. */
export function needsConfirm(dev: DevInstallView | null, warnings: readonly DevInstallWarning[]): boolean {
  return warnings.length > 0 || (dev?.workers ?? 0) > 0 || (dev?.turns ?? 0) > 0 || (dev?.updates ?? 0) > 0;
}

const EN = {
  update: "Update", updating: "Updating…", downloading: "Downloading", ready: "Restart", error: "Retry", go: "Update and restart", close: "Close",
  to: (v: string) => `Update to ${v}`,
  page: (v: string) => `Open the download page for ${v}`,
  title: "Updates", auto: "Check automatically", status: "Status", check: "Check for updates", checking: "Checking…", releasePage: "Open release page",
  newest: (v: string, when: string) => `You have the newest version, ${v} (checked ${when}).`,
  found: (v: string) => `Version ${v} is available.`,
  never: (v: string) => `This is Botling ${v}. Not checked yet.`,
  failed: (why: string) => `Could not check for updates: ${why}`,
  stepFailed: {
    download: (why: string) => `Download failed: ${why}`,
    restart: (why: string) => `Could not restart to update: ${why}`,
    install: (why: string) => `Could not install the build: ${why}`,
    open: (why: string) => `Could not open the download page: ${why}`,
  },
  releaseFailed: (why: string) => `Could not open the release page: ${why}`,
  noRelease: "No release has been published yet.",
  fromSource: "This copy runs from source: update the source to update it.",
  deb: "A .deb install cannot update itself. Update opens the download page.",
  unseen: "Running work cannot be checked",
  finish: (v: string) => `Finish updating to ${v}`, now: "Restart now",
  stillOld: (v: string) => `Part of Botling is still ${v}.`,
  byItself: "It restarts by itself once they are done.",
  commands: (n: number) => (n === 1 ? "1 background command will be stopped" : `${n} background commands will be stopped`),
  workers: (n: number) => (n === 1 ? "1 running worker will be interrupted" : `${n} running workers will be interrupted`),
  turns: (n: number) => (n === 1 ? "1 bot is in a turn" : `${n} bots are in a turn`),
  updates: (n: number) => (n === 1 ? "1 engine update is under way and will be cut off" : `${n} engine updates are under way and will be cut off`),
  warnings: {
    bots: "It changes what bots are told or allowed to do",
    unknown: "Changes to what bots may do cannot be shown",
    dirty: "It was built from uncommitted changes",
  } satisfies Record<DevInstallWarning, string>,
};
const ZH: typeof EN = {
  update: "更新", updating: "更新中…", downloading: "下載中", ready: "重啟更新", error: "重試更新", go: "更新並重啟", close: "關閉",
  to: (v) => `更新至 ${v}`,
  page: (v) => `開啟 ${v} 的下載頁`,
  title: "更新", auto: "自動檢查更新", status: "狀態", check: "檢查更新", checking: "檢查中…", releasePage: "開啟版本頁面",
  newest: (v, when) => `已是最新版本 ${v}（${when} 檢查）。`,
  found: (v) => `有新版本 ${v}。`,
  never: (v) => `目前是 Botling ${v}，尚未檢查。`,
  failed: (why) => `無法檢查更新：${why}`,
  stepFailed: {
    download: (why) => `下載失敗：${why}`,
    restart: (why) => `無法重啟更新：${why}`,
    install: (why) => `無法安裝：${why}`,
    open: (why) => `無法開啟下載頁：${why}`,
  },
  releaseFailed: (why) => `無法開啟版本頁面：${why}`,
  noRelease: "目前還沒有發佈任何版本。",
  fromSource: "這份是從原始碼執行的，請用更新原始碼的方式更新。",
  deb: ".deb 安裝版無法自行更新，按「更新」會開啟下載頁。",
  unseen: "無法確認是否有工作正在執行",
  finish: (v) => `完成更新至 ${v}`, now: "立即重啟",
  stillOld: (v) => `Botling 有一部分還是 ${v}。`,
  byItself: "工作做完後會自動重啟。",
  commands: (n) => `${n} 個背景指令會被停止`,
  workers: (n) => `${n} 個執行中的 worker 會被中斷`,
  turns: (n) => `${n} 個 bot 正在回合中`,
  updates: (n) => `${n} 個引擎正在更新，會被中斷`,
  warnings: { bots: "它改了 bot 收到的指示或可做的事", unknown: "無法顯示 bot 可做的事有沒有改變", dirty: "它是用未提交的變更建置的" },
};

/** The words in the app's language. */
export const updateWords = (lang: string | null | undefined) => (lang === "zh-Hant" ? ZH : EN);

/** A failed step in the app's language, then its cause. */
export const errorText = (lang: string | null | undefined, entry: Extract<UpdateEntry, { kind: "error" }>) => updateWords(lang).stepFailed[entry.retry](entry.message);

export function updateLabel(lang: string | null | undefined, entry: UpdateEntry): string {
  const text = updateWords(lang);
  switch (entry.kind) {
    case "available": case "build": case "page": return text.update;
    case "downloading": return entry.percent === null ? text.downloading : `${entry.percent}%`; // the row is narrow: the number says it
    case "ready": case "service": return text.ready;
    case "updating": return text.updating;
    case "error": return text.error;
    default: return "";
  }
}

/** Settings → Updates' status line: what the last check said. A check that failed never reads as "the newest". */
export function updateStatus(lang: string | null | undefined, view: UpdateView | null, checking: boolean, checkFailed: string | null): string {
  const text = updateWords(lang);
  if (checking) return text.checking;
  if (checkFailed !== null) return text.failed(checkFailed);
  if (!view) return "";
  if (view.noRelease) return text.noRelease;
  // An older main has no `checkError`: its `error` says it.
  const why = view.checkError === undefined ? view.error?.split("\n")[0] : view.checkError;
  if (why) return view.newer ? `${text.failed(why)} ${text.found(view.newer.version)}` : text.failed(why);
  if (view.newer) return text.found(view.newer.version);
  return view.checkedAt ? text.newest(view.current, new Date(view.checkedAt).toLocaleString(lang === "zh-Hant" ? "zh-TW" : undefined)) : text.never(view.current);
}
