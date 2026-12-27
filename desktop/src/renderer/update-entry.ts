// The sidebar's Update button: what it shows for a newer release (main's UpdateView plus what this window is doing: a
// download under way, a failed step) or for a developer build whose install card waits. Pure, so the transitions are
// tested without a window.
import type { UpdateView } from "../contract";
import type { DevInstallView, DevInstallWarning } from "../contract/dev-install";

export type UpdateEntry =
  | { kind: "none" }
  | { kind: "available"; version: string }
  | { kind: "downloading"; version: string; percent: number | null }
  | { kind: "ready"; version: string }
  | { kind: "error"; version: string; message: string; retry: "download" | "restart" | "install" }
  | { kind: "build"; version: string; cardId: string }
  | { kind: "updating"; version: string };

export interface UpdateLocal { downloading: boolean; error: string | null; failedStep: "download" | "restart" | null }

export function updateEntry(view: UpdateView | null, local: UpdateLocal): UpdateEntry {
  // Nothing where the check is off, there is nothing newer, or this install cannot update itself (a development run).
  if (!view || !view.enabled || !view.newer || view.installError) return { kind: "none" };
  const version = view.newer.version;
  const ready = view.readyVersion === version;
  if (local.error && local.failedStep) return { kind: "error", version, message: local.error, retry: local.failedStep };
  if (ready) return { kind: "ready", version };
  if (local.downloading) return { kind: "downloading", version, percent: view.downloadPercent ?? null };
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

/** Whether a press that restarts has to say first what it interrupts or what the build's card warns of. */
export function needsConfirm(dev: DevInstallView | null, warnings: readonly DevInstallWarning[]): boolean {
  return warnings.length > 0 || (dev?.workers ?? 0) > 0 || (dev?.turns ?? 0) > 0;
}

const EN = {
  update: "Update", updating: "Updating…", downloading: "Downloading", ready: "Restart", error: "Retry", go: "Update and restart", close: "Close",
  to: (v: string) => `Update to ${v}`,
  unseen: "Running work cannot be checked",
  workers: (n: number) => (n === 1 ? "1 running worker will be interrupted" : `${n} running workers will be interrupted`),
  turns: (n: number) => (n === 1 ? "1 bot is in a turn" : `${n} bots are in a turn`),
  warnings: {
    bots: "It changes what bots are told or allowed to do",
    unknown: "Changes to what bots may do cannot be shown",
    dirty: "It was built from uncommitted changes",
  } satisfies Record<DevInstallWarning, string>,
};
const ZH: typeof EN = {
  update: "更新", updating: "更新中…", downloading: "下載中", ready: "重啟更新", error: "重試更新", go: "更新並重啟", close: "關閉",
  to: (v) => `更新至 ${v}`,
  unseen: "無法確認是否有工作正在執行",
  workers: (n) => `${n} 個執行中的 worker 會被中斷`,
  turns: (n) => `${n} 個 bot 正在回合中`,
  warnings: { bots: "它改了 bot 收到的指示或可做的事", unknown: "無法顯示 bot 可做的事有沒有改變", dirty: "它是用未提交的變更建置的" },
};

/** The words in the app's language. */
export const updateWords = (lang: string | null | undefined) => (lang === "zh-Hant" ? ZH : EN);

export function updateLabel(lang: string | null | undefined, entry: UpdateEntry): string {
  const text = updateWords(lang);
  switch (entry.kind) {
    case "available": case "build": return text.update;
    case "downloading": return entry.percent === null ? text.downloading : `${entry.percent}%`; // the row is narrow: the number says it
    case "ready": return text.ready;
    case "updating": return text.updating;
    case "error": return text.error;
    default: return "";
  }
}
