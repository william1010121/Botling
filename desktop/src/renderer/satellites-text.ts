// Settings → Satellites (card R19): the one line each satellite row shows for its state. Every state of the failure
// table (docs/remote-server-ssh.md "Failure modes") and every stop state of the supervisor (R05), the link (R09) and
// setup (R07/R08) has a text here (CS-14: an error never goes unseen). Pure, so a test checks every state has words.
import type { SatelliteSetupRunView, SatelliteSetupStep, SatelliteStatusView, SatelliteView } from "../contract/satellites";
import type { SatelliteHostView } from "../contract/views";
import { SATELLITE_SETUP_STEPS } from "../contract/satellites";

export type Lang = "en" | "zh-Hant";
/** How the row is coloured: `ok` live, `busy` working, `idle` nothing yet, `warn` waiting on something, `error` the user must act. */
export type Tone = "ok" | "busy" | "idle" | "warn" | "error";
export interface RowLine { tone: Tone; text: string; /** A command the user runs themselves, shown verbatim (linger). */ command?: string; /** The user can act with Retry. */ retry?: boolean }

const pick = (lang: Lang, en: string, zh: string) => (lang === "zh-Hant" ? zh : en);

const STEP: Record<SatelliteSetupStep, [string, string]> = {
  platform: ["checking the platform", "檢查平台"],
  linger: ["checking linger", "檢查 linger"],
  install: ["installing Node and the bundle", "安裝 Node 與套件"],
  config: ["writing the configuration", "寫入設定"],
  service: ["starting the service", "啟動服務"],
  health: ["waiting for botlingd to answer", "等 botlingd 回應"],
};

export function stepText(step: SatelliteSetupStep | null, lang: Lang): string {
  if (step === null) return pick(lang, "Starting setup…", "開始設定…");
  const index = SATELLITE_SETUP_STEPS.indexOf(step) + 1;
  const [en, zh] = STEP[step];
  return pick(lang, `Setting up · ${index}/${SATELLITE_SETUP_STEPS.length} ${en}…`, `設定中 · ${index}/${SATELLITE_SETUP_STEPS.length} ${zh}…`);
}

/** Setup's error kinds (setup.ts SetupErrorKind, install.ts InstallErrorKind, the registry's refusals) in words. */
const SETUP_FAIL: Record<string, [string, string]> = {
  linger: ["Linger is off: run this on the satellite, then set up again", "linger 未開啟：請在衛星機上執行下面的指令，再重新設定"],
  systemd: ["Needs systemd user services (Linux with systemd)", "需要 systemd 使用者服務（有 systemd 的 Linux）"],
  config: ["The satellite refused its configuration", "衛星機拒絕了設定"],
  service: ["The service could not be written or started", "服務無法寫入或啟動"],
  health: ["botlingd did not answer after starting; the previous bundle is kept", "botlingd 啟動後沒有回應；舊版本仍保留"],
  remove: ["Could not remove the old install", "無法移除舊安裝"],
  platform: ["Not a supported Linux (x64 or arm64 with base64, grep and GNU mv)", "不支援的平台（需要 x64 或 arm64 Linux，含 base64、grep、GNU mv）"],
  busy: ["Another setup holds the satellite's install lock", "另一個設定正持有衛星機的安裝鎖"],
  hash: ["The uploaded bundle did not match its checksum", "上傳的套件校驗碼不符"],
  download: ["Node could not be downloaded on the satellite", "衛星機無法下載 Node"],
  node: ["Node could not be installed", "無法安裝 Node"],
  unpack: ["The bundle could not be unpacked", "無法解開套件"],
  "try-run": ["The new bundle did not start (--version)", "新套件無法啟動（--version）"],
  forbidden: ["SSH satellites were turned off during setup", "設定途中 SSH 衛星機被關閉"],
  not_found: ["The satellite was removed during setup", "設定途中衛星機已被移除"],
};

export function setupFailText(error: NonNullable<SatelliteSetupRunView["error"]>, lang: Lang): string {
  const words = Object.hasOwn(SETUP_FAIL, error.kind) ? SETUP_FAIL[error.kind]! : (["Setup failed", "設定失敗"] as [string, string]);
  return `${pick(lang, ...words)}: ${error.message}`;
}

const SSH_STOP: Record<string, [string, string]> = {
  "host-key": ["Host key changed or unknown; check it with ssh, then retry", "主機金鑰已變更或未知；請先用 ssh 確認，再重試"],
  auth: ["Permission denied; fix the key or account, then retry", "權限遭拒（Permission denied）；修好金鑰或帳號後重試"],
  "no-agent": ["No ssh agent with a key; start or unlock it, then retry", "沒有帶金鑰的 ssh agent；啟動或解鎖後重試"],
  "unknown-alias": ["The alias is not in your ssh config; add it, then retry", "ssh config 裡沒有這個別名；加入後重試"],
  // R05: the user's ssh config forks the master into the background after login (ForkAfterAuthentication or -f).
  fork: ["Your ssh config sends this alias to the background after login; turn that off for it, then retry", "ssh config 會讓這個別名登入後轉到背景；請對它關閉後重試"],
};

const LINK_STOP: Record<string, [string, string]> = {
  "not-satellite": ["It is not set up as this Mac's satellite; set it up again", "它不是這台 Mac 的衛星機；請重新設定"],
  token: ["Its peer token is missing or refused; set it up again", "peer token 遺失或被拒；請重新設定"],
  incompatible: ["Needs update: its version does not match this app; update it", "需要更新：版本與本 app 不相容；請更新"],
  diverged: ["Its event log no longer matches this Mac's copy; retry to resync", "事件紀錄與這台 Mac 的不一致；重試以重新同步"],
  store: ["This Mac could not store the satellite's events; retry", "這台 Mac 無法儲存衛星機的事件；請重試"],
};

/**
 * The row's line, most urgent first: a running setup, a stop state (SSH, then link), a failed or waiting setup, then
 * where the link is. `status` absent (nothing running for it in this build) reads from the registry alone.
 */
export function rowLine(satellite: SatelliteView, run: SatelliteSetupRunView | undefined, status: SatelliteStatusView | undefined, lang: Lang, now = Date.now()): RowLine {
  if (satellite.corrupt) return { tone: "error", text: pick(lang, "Its stored record is damaged: set its folders again or remove it", "儲存的紀錄已損壞：請重新設定資料夾或移除") };
  if (run?.phase === "running") return { tone: "busy", text: stepText(run.step, lang) };
  const ssh = status?.ssh;
  if (ssh?.kind === "stopped") {
    const words = ssh.reason && Object.hasOwn(SSH_STOP, ssh.reason) ? SSH_STOP[ssh.reason]! : (["SSH stopped", "SSH 已停止"] as [string, string]);
    return { tone: "error", text: `${pick(lang, ...words)}${ssh.message ? ` — ${ssh.message}` : ""}`, retry: true };
  }
  const link = status?.link;
  if (link?.kind === "stopped") {
    const words = link.reason && Object.hasOwn(LINK_STOP, link.reason) ? LINK_STOP[link.reason]! : (["Link stopped", "連線已停止"] as [string, string]);
    return { tone: "error", text: `${pick(lang, ...words)}${link.message ? ` — ${link.message}` : ""}`, retry: true };
  }
  if (run?.phase === "failed" && run.error) return { tone: "error", text: setupFailText(run.error, lang), ...(run.error.command ? { command: run.error.command } : {}) };
  if (run?.phase === "waiting") {
    const n = run.workers;
    return { tone: "warn", text: n === null || n === undefined
      ? pick(lang, "New version staged; the old one keeps serving until its workers are known to be done", "新版本已就緒；在確認沒有工作者前，舊版本繼續服務")
      : pick(lang, `Needs update, waiting for ${n} worker${n === 1 ? "" : "s"} to finish`, `需要更新，等 ${n} 個工作者結束`) };
  }
  if (satellite.state === "setup") return { tone: "idle", text: pick(lang, "Added, not set up yet", "已加入，尚未設定") };
  if (ssh?.kind === "waiting" || link?.kind === "waiting") {
    const message = (link?.kind === "waiting" ? link.message : undefined) ?? (ssh?.kind === "waiting" ? ssh.message : undefined);
    const since = link?.linkedAt ? pick(lang, `, last linked ${ago(now - link.linkedAt, lang)}`, `，上次連線 ${ago(now - link.linkedAt, lang)}`) : "";
    return { tone: "warn", text: `${pick(lang, "Satellite offline, reconnecting", "衛星機離線，重新連線中")}${since}${message ? ` — ${message}` : ""}` };
  }
  if (ssh?.kind === "unverified") return { tone: "busy", text: pick(lang, "Checking the connection after sleep…", "睡眠後檢查連線中…") };
  if (ssh?.kind === "connecting" || link?.kind === "connecting") return { tone: "busy", text: pick(lang, "Connecting…", "連線中…") };
  if (link?.kind === "live") {
    const bundle = link.bundle ?? satellite.bundle;
    return { tone: "ok", text: pick(lang, `Connected${bundle ? ` · ${shortBundle(bundle)}` : ""}`, `已連線${bundle ? ` · ${shortBundle(bundle)}` : ""}`) };
  }
  if (link && link.linkedAt !== null) return { tone: "warn", text: pick(lang, `Satellite offline, last linked ${ago(now - link.linkedAt, lang)}`, `衛星機離線，上次連線 ${ago(now - link.linkedAt, lang)}`) };
  const bundle = satellite.bundle ? ` · ${shortBundle(satellite.bundle)}` : "";
  return { tone: "idle", text: pick(lang, `Set up${bundle}; not connected`, `已設定${bundle}；未連線`) };
}

/** `4.0.0+<sha256>` as `4.0.0+1a2b3c4`. */
export function shortBundle(bundle: string): string {
  const plus = bundle.indexOf("+");
  return plus < 0 ? bundle : `${bundle.slice(0, plus)}+${bundle.slice(plus + 1, plus + 8)}`;
}

function ago(ms: number, lang: Lang): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 1) return pick(lang, "just now", "剛才");
  if (minutes < 60) return pick(lang, `${minutes} min ago`, `${minutes} 分鐘前`);
  const hours = Math.round(minutes / 60);
  if (hours < 48) return pick(lang, `${hours} h ago`, `${hours} 小時前`);
  return pick(lang, `${Math.round(hours / 24)} days ago`, `${Math.round(hours / 24)} 天前`);
}

/** Every reason the tables above name: what the test walks. */
export const KNOWN = { setup: Object.keys(SETUP_FAIL), ssh: Object.keys(SSH_STOP), link: Object.keys(LINK_STOP) } as const;

/**
 * R16: a satellite worker's host badge in words (its tooltip and accessible name): where it runs, and offline / gone.
 * Offline says the text already shown stays (CS-14): only the satellite's link is down, its work goes on there.
 */
export function satelliteBadgeText(satellite: SatelliteHostView, lang: string | null | undefined): string {
  const zh: Lang = lang === "zh-Hant" ? "zh-Hant" : "en";
  const place = satellite.place;
  if (satellite.state === "offline") {
    return pick(zh, `On ${place} · offline: its work goes on there; what is shown stays`, `在 ${place} · 離線：工作在那台機器上繼續，已顯示的內容保留`);
  }
  if (satellite.state === "gone") return pick(zh, `On ${place} · removed from this app: its run is no longer followed`, `在 ${place} · 已從此 App 移除：不再追蹤它的執行`);
  return pick(zh, `Runs on ${place} (another machine)`, `在 ${place} 執行（另一台機器）`);
}
