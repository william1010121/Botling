// Released versions. electron-updater finds, downloads and installs them from the GitHub Releases feed that
// electron-builder writes (latest.yml, latest-mac.yml, latest-linux.yml, signed by the platform's own
// certificate), the same way on macOS, Windows and Linux (AppImage). A Linux .deb cannot update itself, so
// there it says a newer version exists and opens its release page (the sidebar's Update button and Settings).
// A run from source looks only when asked and is updated from source. Developer builds are a different path
// (botling.dev and core/self-update.ts).
import { readFileSync, writeFileSync } from "node:fs";
import type { ReleaseView, UpdateView } from "../contract";
import { releaseChannel } from "../../release-channel.cjs";

export const REPOSITORY = "william1010121/Botling";
export const RELEASE_PAGE = `https://github.com/${REPOSITORY}/releases/`;
export const CHECK_EVERY_MS = 6 * 60 * 60_000;

export interface Version { major: number; minor: number; patch: number; pre: string[] }

export function parseVersion(text: string): Version | null {
  const match = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-([0-9A-Za-z.-]{1,60}))?(?:\+[0-9A-Za-z.-]*)?$/.exec(text.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), pre: match[4] ? match[4].split(".") : [] };
}

/** Semver's order: <0 when a is older than b. A prerelease is older than its release. */
export function compareVersions(a: Version, b: Version): number {
  for (const key of ["major", "minor", "patch"] as const) if (a[key] !== b[key]) return a[key] - b[key];
  if (!a.pre.length || !b.pre.length) return (b.pre.length ? 1 : 0) - (a.pre.length ? 1 : 0);
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index++) {
    const x = a.pre[index];
    const y = b.pre[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const nx = /^\d+$/.test(x) ? Number(x) : null;
    const ny = /^\d+$/.test(y) ? Number(y) : null;
    if (nx !== null && ny !== null) return nx - ny;
    if (nx !== null) return -1;
    if (ny !== null) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/** What electron-updater says about a release (the fields read). */
export interface UpdateInfoLike {
  version: string;
  releaseName?: string | null;
  releaseDate?: string;
  files?: { url: string }[];
  path?: string;
}
/** How this copy gets a newer release (`UpdateView.updateBy`): it downloads and restarts itself (`app`), it opens the
 * release page (`page`: a Linux .deb), or its source is updated (`source`: not packaged). */
export type UpdateBy = NonNullable<UpdateView["updateBy"]>;
export function updateBy(env: { packaged: boolean; platform: string; appImage: string | undefined }): UpdateBy {
  if (!env.packaged) return "source";
  return env.platform === "linux" && !env.appImage ? "page" : "app";
}
const CANNOT_UPDATE: Record<Exclude<UpdateBy, "app">, string> = {
  source: "this is a development run, which does not update itself.",
  page: "this Linux package (.deb) cannot update itself; download the new version from the release page.",
};
/** electron-updater's codes for a channel without a published release: no tag of the channel, or an empty feed. */
const NO_RELEASE_CODES = new Set(["ERR_UPDATER_NO_PUBLISHED_VERSIONS", "ERR_XML_MISSED_ELEMENT"]);

/** The part of electron-updater's AppUpdater this file uses, so tests can stand in for it. */
export interface UpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowPrerelease: boolean;
  allowDowngrade: boolean;
  channel: string | null;
  checkForUpdates(): Promise<{ isUpdateAvailable?: boolean; updateInfo: UpdateInfoLike } | null>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  on(event: "update-downloaded", listener: (info: UpdateInfoLike) => void): unknown;
  on(event: "download-progress", listener: (progress: { percent: number }) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

/** A name electron-updater may be given as a channel besides `latest`: `v<major>` (release-channel.cjs). */
const isChannel = (channel: string | undefined): channel is string => channel !== undefined && /^v\d{1,6}$/.test(channel);

/** The channel a build follows: `v<major>` of its own version (3.x follows `v3`, 4.x follows `v4`; the same rule that names the
 * feed electron-builder writes and the tag release-check.mjs accepts), or undefined (GitHub's Latest) for a version without a major. */
export function updateChannel(version: string): string | undefined {
  return releaseChannel(version) ?? undefined;
}

export interface UpdaterOptions {
  current: string;
  channel?: string;
  updater: UpdaterLike;
  /** Whether Settings has the check on (asked each time: the core keeps settings.json). */
  enabled: () => Promise<boolean>;
  by: UpdateBy;
  /** The last result, kept across starts (`<data>/updates.json`). */
  load: () => { checkedAt: number; newer: ReleaseView | null } | null;
  save: (state: { checkedAt: number; newer: ReleaseView | null }) => void;
  now?: () => number;
}

/** `load` and `save` over `file`. */
export function keptState(file: string): Pick<UpdaterOptions, "load" | "save"> {
  return {
    load: () => {
      try {
        const value = JSON.parse(readFileSync(file, "utf8"));
        return typeof value?.checkedAt === "number" ? { checkedAt: value.checkedAt, newer: value.newer ?? null } : null;
      } catch { return null; }
    },
    save: (state) => { try { writeFileSync(file, JSON.stringify(state)); } catch { /* the next check tries again */ } },
  };
}

/**
 * electron-updater skips an app that is not packaged and has no app-update.yml: a run from source gets both, so that
 * "Check for updates" really looks (it is asked by hand only, and never downloads).
 */
export function feedSourceRun(updater: { forceDevUpdateConfig: boolean; setFeedURL(options: { provider: "github"; owner: string; repo: string; channel?: string }): void },
  by: UpdateBy, version: string): void {
  if (by !== "source") return;
  const [owner, repo] = REPOSITORY.split("/") as [string, string];
  updater.forceDevUpdateConfig = true;
  updater.setFeedURL({ provider: "github", owner, repo, channel: updateChannel(version) });
}

/** The release page for a version (always one of this repository's own). A release's tag ends in its update channel
 * (`v3.2.2-v3`, `v4.0.0-v4`: electron-updater only takes a tag whose pre-release part is the channel), its version does not. */
export const releaseUrl = (version: string, channel?: string) => `${RELEASE_PAGE}tag/v${version}${isChannel(channel) ? `-${channel}` : ""}`;

/** A release as the Settings page and the update notice show it. */
export function releaseView(info: UpdateInfoLike, channel?: string): ReleaseView {
  const asset = info.files?.[0]?.url ?? info.path ?? null;
  return {
    version: info.version.slice(0, 100),
    name: (info.releaseName?.trim() || `Botling ${info.version}`).slice(0, 400),
    url: releaseUrl(info.version, channel),
    publishedAt: info.releaseDate ? String(info.releaseDate).slice(0, 100) : null,
    asset: asset ? asset.slice(0, 400) : null,
  };
}

export class Updater {
  private running: Promise<UpdateView> | null = null;
  private error: string | null = null;
  private checkError: string | null = null;
  private noRelease = false;
  private downloading: Promise<UpdateView> | null = null;
  private downloaded: string | null = null;
  private percent: number | null = null;

  constructor(private readonly options: UpdaterOptions) {
    const updater = options.updater;
    updater.autoDownload = false;            // Downloading is the user's click.
    updater.autoInstallOnAppQuit = false;    // A normal quit never installs.
    updater.allowDowngrade = false;
    // A prerelease build (a trial) follows prereleases; a stable one does not.
    updater.allowPrerelease = (parseVersion(options.current)?.pre.length ?? 0) > 0;
    if (isChannel(options.channel)) {
      updater.channel = options.channel;
      // electron-updater turns allowDowngrade on when a channel is set; keep downgrades off.
      updater.allowDowngrade = false;
      updater.allowPrerelease = true;
    }
    updater.on("update-downloaded", (info) => { this.downloaded = info.version; });
    updater.on("download-progress", (progress) => {
      this.percent = Number.isFinite(progress.percent) ? Math.max(0, Math.min(100, Math.round(progress.percent))) : null;
    });
  }

  /** The state as last known, without fetching. */
  view(enabled: boolean): UpdateView {
    const saved = this.options.load();
    const newer = !this.noRelease && saved?.newer && this.stillNewer(saved.newer) ? saved.newer : null;
    return {
      current: this.options.current, enabled, newer, checkedAt: saved?.checkedAt ?? null, error: this.error,
      installError: this.options.by === "app" ? null : CANNOT_UPDATE[this.options.by], readyVersion: this.downloaded,
      downloadPercent: this.percent, updateBy: this.options.by, checkError: this.checkError, noRelease: this.noRelease,
    };
  }

  /** The state as last known, with the setting: never fetches. */
  async peek(): Promise<UpdateView> { return this.view(await this.options.enabled()); }

  /** Checks when on and due (or always when `manual`); one check at a time. */
  async check(manual: boolean): Promise<UpdateView> {
    const enabled = await this.options.enabled();
    if (!manual && !enabled) return this.view(false);
    // A run from source is updated from source: nothing is fetched unless the user asks.
    if (!manual && this.options.by === "source") return this.view(enabled);
    const saved = this.options.load();
    const now = (this.options.now ?? Date.now)();
    if (!manual && saved && now - saved.checkedAt < CHECK_EVERY_MS && now >= saved.checkedAt) return this.view(enabled);
    this.running ??= (async () => {
      try {
        const result = await this.options.updater.checkForUpdates();
        // Null: electron-updater is not active for this copy. Nothing was looked up, so nothing is "newest".
        if (!result) throw new Error("this copy cannot check for updates.");
        const available = result.isUpdateAvailable !== false;
        const info = result.updateInfo;
        const newer = available && info && this.stillNewer({ version: info.version }) ? releaseView(info, this.options.channel) : null;
        this.error = null;
        this.checkError = null;
        this.noRelease = false;
        this.options.save({ checkedAt: (this.options.now ?? Date.now)(), newer });
      } catch (failure) {
        // electron-updater's messages carry a stack and headers after their first line.
        this.checkError = String((failure as Error)?.message ?? failure).split("\n")[0]!.trim().slice(0, 300);
        this.noRelease = NO_RELEASE_CODES.has(String((failure as { code?: unknown })?.code));
        this.error = `Could not check for updates: ${this.checkError}`;
      }
      return this.view(enabled);
    })().finally(() => { this.running = null; });
    return this.running;
  }

  /** Downloads the newer release (electron-updater verifies it against the feed's checksum and the platform signature). */
  async download(): Promise<UpdateView> {
    const enabled = await this.options.enabled();
    if (this.options.by !== "app") throw new Error(CANNOT_UPDATE[this.options.by]);
    const newer = this.options.load()?.newer;
    if (!newer || !this.stillNewer(newer)) throw new Error("There is no newer release.");
    this.downloading ??= (async () => {
      this.percent = null;
      try { if (this.downloaded !== newer.version) await this.options.updater.downloadUpdate(); this.error = null; }
      catch (failure) { this.error = `Download failed: ${String((failure as Error)?.message ?? failure).slice(0, 300)}`; throw failure; }
      finally { this.percent = null; }
      return this.view(enabled);
    })().finally(() => { this.downloading = null; this.percent = null; });
    return this.downloading;
  }

  /** The version downloaded and ready to install, or null. */
  get ready(): string | null { return this.downloaded; }

  /**
   * Quits and installs the downloaded release (the caller has saved running work first). `failed` hears an error after
   * that, with the app still running (macOS: Squirrel's own step comes after this call).
   */
  restart(failed?: (error: Error) => void) {
    if (!this.downloaded) throw new Error("Nothing is downloaded yet.");
    if (failed) this.options.updater.on("error", failed);
    this.options.updater.quitAndInstall(true, true);
  }

  /** The page to open for the newer release, or null. */
  releasePage(): string | null {
    const newer = this.options.load()?.newer;
    return newer && this.stillNewer(newer) && newer.url.startsWith(RELEASE_PAGE) ? newer.url : null;
  }

  private stillNewer(release: { version: string }): boolean {
    const mine = parseVersion(this.options.current);
    const theirs = parseVersion(release.version);
    return !!mine && !!theirs && compareVersions(theirs, mine) > 0;
  }
}

/** Runs one install request (a release's download and restart) at a time; another one meanwhile is refused. */
export function installSlot() {
  let busy = false;
  return {
    busy: () => busy,
    run: async <T>(action: () => Promise<T>): Promise<T> => {
      if (busy) throw new Error("Another install is in progress");
      busy = true;
      try { return await action(); } finally { busy = false; }
    },
  };
}
