// The update check (src/main/updates.ts) on top of electron-updater: what counts as newer, when main looks (on by
// default, at most every 6 hours, Check now always), the download and the restart. electron-updater itself is
// replaced by a stand-in; no network, no real install.
import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECK_EVERY_MS, Updater, compareVersions, feedSourceRun, installSlot, keptState, updateBy, updateChannel, parseVersion, releaseUrl, releaseView, type UpdateInfoLike, type UpdaterLike } from "../../src/main/updates";

const page = (version: string) => `https://github.com/william1010121/Botling/releases/tag/v${version}`;
const info = (version: string, extra: Partial<UpdateInfoLike> = {}): UpdateInfoLike => ({ version, releaseName: `Botling ${version}`, releaseDate: "2026-10-01T00:00:00Z", files: [{ url: `Botling-2-${version}-mac-arm64.zip` }], ...extra });

describe("versions", () => {
  it("orders as semver does", () => {
    const order = ["2.0.0-dev.0", "2.0.0-dev.1", "2.0.0-rc.1", "2.0.0", "2.0.1", "2.1.0", "10.0.0"];
    for (let index = 1; index < order.length; index++) {
      expect(compareVersions(parseVersion(order[index - 1]!)!, parseVersion(order[index]!)!), `${order[index - 1]} < ${order[index]}`).toBeLessThan(0);
    }
    expect(compareVersions(parseVersion("v2.0.0")!, parseVersion("2.0.0")!)).toBe(0);
    expect(parseVersion("latest")).toBeNull();
    expect(parseVersion("2.0")).toBeNull();
  });
});

describe("releaseView", () => {
  it("is the release's page (always this repository's), name, date and download", () => {
    expect(releaseView(info("2.1.0"))).toEqual({ version: "2.1.0", name: "Botling 2.1.0", url: page("2.1.0"), publishedAt: "2026-10-01T00:00:00Z", asset: "Botling-2-2.1.0-mac-arm64.zip" });
    expect(releaseView(info("2.1.0", { releaseName: null, files: [], releaseDate: undefined }))).toMatchObject({ name: "Botling 2.1.0", asset: null, publishedAt: null });
  });
});

describe("a Botling 3 release page (the tag ends in the update channel)", () => {
  it("releaseUrl names tag v<version>-v3 for channel v3 and any other channel name changes nothing", () => {
    expect(releaseUrl("3.2.2", "v3")).toBe(`${page("3.2.2")}-v3`);
    expect(releaseUrl("3.2.2")).toBe(page("3.2.2"));
    expect(releaseUrl("3.2.2", "beta")).toBe(page("3.2.2"));
    expect(releaseUrl("3.2.2", "../x")).toBe(page("3.2.2"));
    expect(releaseUrl("4.0.0", "v4")).toBe(`${page("4.0.0")}-v4`);
    expect(releaseView(info("3.2.2"), "v3").url).toBe(`${page("3.2.2")}-v3`);
    expect(releaseView(info("4.0.0"), "v4").url).toBe(`${page("4.0.0")}-v4`);
    expect(releaseView(info("2.1.0")).url).toBe(page("2.1.0"));
  });
  it("a v3 check saves and opens the -v3 tag's page; a 2.x check keeps v<version>", async () => {
    const run = async (channel: string | undefined, current: string, version: string) => {
      let saved: { checkedAt: number; newer: any } | null = null;
      const fake: UpdaterLike = {
        autoDownload: true, autoInstallOnAppQuit: true, allowPrerelease: false, allowDowngrade: true, channel: null,
        checkForUpdates: async () => ({ isUpdateAvailable: true, updateInfo: info(version) }),
        downloadUpdate: async () => [], quitAndInstall: () => {}, on: (() => {}) as UpdaterLike["on"],
      };
      const updater = new Updater({ current, channel, updater: fake, enabled: async () => true, by: "app", load: () => saved, save: (state) => { saved = state; }, now: () => 1 });
      await updater.check(true);
      return updater.releasePage();
    };
    expect(await run("v3", "3.2.1", "3.2.2")).toBe(`${page("3.2.2")}-v3`);
    expect(await run("v4", "4.0.0", "4.0.1")).toBe(`${page("4.0.1")}-v4`);
    expect(await run(undefined, "2.6.0", "2.6.1")).toBe(page("2.6.1"));
    expect(await run("beta", "2.6.0", "2.6.1")).toBe(page("2.6.1"));
  });
});

describe("Updater", () => {
  function make(enabled: boolean, opts: { newest?: UpdateInfoLike | null; by?: "app" | "page" | "source"; current?: string; channel?: string; fail?: Error } = {}) {
    let saved: { checkedAt: number; newer: any } | null = null;
    let now = 1_000_000;
    const calls = { check: 0, download: 0, install: [] as unknown[][] };
    let downloaded: ((info: UpdateInfoLike) => void) | null = null;
    let progress: ((progress: { percent: number }) => void) | null = null;
    let midDownload: (() => void) | null = null;
    let channelValue: string | null = null;
    const newest = opts.newest === undefined ? info("2.0.2") : opts.newest;
    const fake: UpdaterLike = {
      autoDownload: true, autoInstallOnAppQuit: true, allowPrerelease: true, allowDowngrade: true,
      get channel() { return channelValue; },
      set channel(value: string | null) {
        channelValue = value;
        // Mirrors electron-updater, which turns allowDowngrade on when channel is set.
        if (value) fake.allowDowngrade = true;
      },
      // electron-updater answers null only where its updater is not active: nothing was looked up.
      checkForUpdates: async () => { calls.check++; if (opts.fail) throw opts.fail; return newest ? { isUpdateAvailable: true, updateInfo: newest } : null; },
      downloadUpdate: async () => { calls.download++; progress?.({ percent: 42.4 }); midDownload?.(); downloaded?.(newest!); return []; },
      quitAndInstall: (...args) => { calls.install.push(args); },
      on: ((event: string, listener: never) => { if (event === "download-progress") progress = listener; else downloaded = listener; }) as UpdaterLike["on"],
    };
    const updater = new Updater({
      current: opts.current ?? "2.0.0", channel: opts.channel, updater: fake, enabled: async () => enabled, by: opts.by ?? "app",
      load: () => saved, save: (state) => { saved = state; }, now: () => now,
    });
    return { updater, fake, calls, onDownload: (fn: () => void) => { midDownload = fn; }, tick: (ms: number) => { now += ms; } };
  }

  it("never downloads or installs by itself, and a stable build ignores prereleases", () => {
    const { fake } = make(true);
    expect(fake).toMatchObject({ autoDownload: false, autoInstallOnAppQuit: false, allowPrerelease: false, allowDowngrade: false, channel: null });
    expect(make(true, { current: "2.0.0-local-trial.1" }).fake.allowPrerelease).toBe(true);
  });
  it("with channel 'v3': sets channel, keeps allowDowngrade false, and enables allowPrerelease", () => {
    const { fake } = make(true, { current: "3.0.0", channel: "v3" });
    expect(fake).toMatchObject({ channel: "v3", allowDowngrade: false, allowPrerelease: true });
    // Any other name (a path to another repository's channel file) is ignored: `latest`, as 2.x.
    expect(make(true, { channel: "../../../../other/repo/releases/download/v9/latest" }).fake).toMatchObject({ channel: null, allowDowngrade: false, allowPrerelease: false });
  });
  it("with channel 'v4': a 4.x app follows v4 the same way", () => {
    const { fake } = make(true, { current: "4.0.0", channel: "v4" });
    expect(fake).toMatchObject({ channel: "v4", allowDowngrade: false, allowPrerelease: true });
  });
  it("updateChannel: the channel is v<major> of the app's own version (3.x follows v3, 4.x follows v4), never the environment", () => {
    expect(updateChannel("3.2.2")).toBe("v3");
    expect(updateChannel("3.0.0-dev.1")).toBe("v3");
    expect(updateChannel("4.0.0")).toBe("v4");
    expect(updateChannel("4.12.3")).toBe("v4");
    expect(updateChannel("")).toBeUndefined();
    expect(updateChannel("garbage")).toBeUndefined();
    const saved = process.env.BOTLING_UPDATE_CHANNEL;
    process.env.BOTLING_UPDATE_CHANNEL = "v3";
    try { expect(updateChannel("4.0.0")).toBe("v4"); } finally { if (saved === undefined) delete process.env.BOTLING_UPDATE_CHANNEL; else process.env.BOTLING_UPDATE_CHANNEL = saved; }
  });
  it("off: looks only when asked (Check now)", async () => {
    const { updater, calls } = make(false);
    expect(await updater.check(false)).toEqual({ current: "2.0.0", enabled: false, newer: null, checkedAt: null, error: null, installError: null, readyVersion: null, downloadPercent: null, updateBy: "app", checkError: null, noRelease: false });
    expect(calls.check).toBe(0);
    const view = await updater.check(true);
    expect(view.newer?.version).toBe("2.0.2");
    expect(calls.check).toBe(1);
    expect(updater.releasePage()).toBe(page("2.0.2"));
  });
  it("on: at most every 6 hours", async () => {
    const { updater, calls, tick } = make(true);
    await updater.check(false);
    await updater.check(false);
    expect(calls.check).toBe(1);
    tick(CHECK_EVERY_MS);
    await updater.check(false);
    expect(calls.check).toBe(2);
  });
  it("nothing when this build is the newest, or the feed says there is no update", async () => {
    expect(await make(true, { newest: info("2.0.0") }).updater.check(true)).toMatchObject({ newer: null, checkError: null, noRelease: false, checkedAt: 1_000_000 });
    const { updater, fake } = make(true);
    fake.checkForUpdates = async () => ({ isUpdateAvailable: false, updateInfo: info("2.0.2") });
    expect(await updater.check(true)).toMatchObject({ newer: null, checkError: null, checkedAt: 1_000_000 });
  });
  it("a check electron-updater did not run is a failed check, never 'newest'", async () => {
    const view = await make(true, { newest: null }).updater.check(true);
    expect(view).toMatchObject({ newer: null, checkedAt: null, checkError: "this copy cannot check for updates." });
  });
  it("a channel with no published release says so, by electron-updater's code (not its sentence)", async () => {
    for (const code of ["ERR_UPDATER_NO_PUBLISHED_VERSIONS", "ERR_XML_MISSED_ELEMENT"]) {
      const { updater } = make(true, { fail: Object.assign(new Error("whatever the words are"), { code }) });
      expect(await updater.check(true)).toMatchObject({ noRelease: true, newer: null, checkedAt: null });
    }
    const offline = make(true, { fail: new Error("No published versions on GitHub") });
    expect(await offline.updater.check(true)).toMatchObject({ noRelease: false });
  });
  it("an older cached release is not offered once the channel has none, and a later good check takes it back", async () => {
    const { updater, fake, tick } = make(true);
    await updater.check(true);
    const good = fake.checkForUpdates;
    fake.checkForUpdates = async () => { throw Object.assign(new Error("none"), { code: "ERR_UPDATER_NO_PUBLISHED_VERSIONS" }); };
    tick(1);
    expect(await updater.check(true)).toMatchObject({ newer: null, noRelease: true });
    fake.checkForUpdates = good;
    expect(await updater.check(true)).toMatchObject({ noRelease: false, checkError: null, newer: { version: "2.0.2" } });
  });
  it("why the check failed is its own field, one line, and a download that fails later does not count as one", async () => {
    const failed = make(true, { fail: new Error("Cannot find v4-linux.yml: 404\n    at stack\nheaders") });
    expect(await failed.updater.check(true)).toMatchObject({ checkError: "Cannot find v4-linux.yml: 404", error: "Could not check for updates: Cannot find v4-linux.yml: 404" });
    const { updater, fake } = make(true);
    await updater.check(true);
    fake.downloadUpdate = async () => { throw new Error("disk full"); };
    await expect(updater.download()).rejects.toThrow("disk full");
    expect(updater.view(true)).toMatchObject({ error: "Download failed: disk full", checkError: null });
  });
  it("a run from source only looks when asked", async () => {
    const { updater, calls } = make(true, { by: "source" });
    expect(await updater.check(false)).toMatchObject({ newer: null, checkedAt: null, updateBy: "source" });
    expect(calls.check).toBe(0);
    expect((await updater.check(true)).newer?.version).toBe("2.0.2");
    expect(calls.check).toBe(1);
  });
  it("a failure is said, not thrown", async () => {
    const { updater } = make(true, { fail: new Error("offline") });
    expect((await updater.check(false)).error).toBe("Could not check for updates: offline");
    expect(updater.releasePage()).toBeNull();
  });
  it("download is an explicit step; restart installs only what was downloaded", async () => {
    const { updater, calls } = make(true);
    expect(() => updater.restart()).toThrow(/Nothing is downloaded/);
    await expect(updater.download()).rejects.toThrow(/no newer release/);
    await updater.check(true);
    const view = await updater.download();
    expect(calls.download).toBe(1);
    expect(view.readyVersion).toBe("2.0.2");
    await updater.download();
    expect(calls.download).toBe(1);
    expect(calls.install).toHaveLength(0);
    updater.restart();
    expect(calls.install).toEqual([[true, true]]);
  });
  it("reports the download's progress while it runs, and none before or after", async () => {
    const { updater, onDownload } = make(true);
    await updater.check(true);
    expect(updater.view(true).downloadPercent).toBeNull();
    const seen: (number | null | undefined)[] = [];
    onDownload(() => seen.push(updater.view(true).downloadPercent));
    await updater.download();
    expect(seen).toEqual([42]);
    expect(updater.view(true)).toMatchObject({ readyVersion: "2.0.2", downloadPercent: null });
  });
  it("where it cannot update itself (a development run, a Linux .deb) it says why and downloads nothing", async () => {
    for (const [by, why] of [["page", /\.deb/], ["source", /development run/]] as const) {
      const { updater, calls } = make(true, { by });
      const view = await updater.check(true);
      expect(view).toMatchObject({ newer: { version: "2.0.2" }, updateBy: by, installError: expect.stringMatching(why) });
      await expect(updater.download()).rejects.toThrow(why);
      expect(calls.download).toBe(0);
    }
    expect(make(true).updater.view(true)).toMatchObject({ updateBy: "app", installError: null });
  });
});

describe("which way this copy gets a newer release", () => {
  it("source when not packaged, the page for a Linux install that is no AppImage, else the app itself", () => {
    expect(updateBy({ packaged: false, platform: "linux", appImage: "/x.AppImage" })).toBe("source");
    expect(updateBy({ packaged: false, platform: "darwin", appImage: undefined })).toBe("source");
    expect(updateBy({ packaged: true, platform: "linux", appImage: undefined })).toBe("page");
    expect(updateBy({ packaged: true, platform: "linux", appImage: "" })).toBe("page");
    expect(updateBy({ packaged: true, platform: "linux", appImage: "/opt/B.AppImage" })).toBe("app");
    expect(updateBy({ packaged: true, platform: "darwin", appImage: undefined })).toBe("app");
    expect(updateBy({ packaged: true, platform: "win32", appImage: undefined })).toBe("app");
  });
});

describe("what main hands the updater", () => {
  it("keeps the last check in its file, takes one it cannot read for none, and never throws on saving", () => {
    const dir = mkdtempSync(join(tmpdir(), "updates-kept-"));
    try {
      const file = join(dir, "updates.json");
      const kept = keptState(file);
      expect(kept.load()).toBeNull();
      writeFileSync(file, "{}");
      expect(kept.load()).toBeNull();
      kept.save({ checkedAt: 5, newer: null });
      expect(kept.load()).toEqual({ checkedAt: 5, newer: null });
      expect(() => keptState(join(dir, "no", "such", "updates.json")).save({ checkedAt: 6, newer: null })).not.toThrow();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("points a run from source, and no other, at the release feed", () => {
    const feeds: unknown[] = [];
    const updater = { forceDevUpdateConfig: false, setFeedURL: (options: unknown) => { feeds.push(options); } };
    feedSourceRun(updater, "app", "4.0.0");
    feedSourceRun(updater, "page", "4.0.0");
    expect([updater.forceDevUpdateConfig, feeds]).toEqual([false, []]);
    feedSourceRun(updater, "source", "4.0.0");
    expect([updater.forceDevUpdateConfig, feeds]).toEqual([true, [{ provider: "github", owner: "william1010121", repo: "Botling", channel: updateChannel("4.0.0") }]]);
  });
});

describe("the install slot", () => {
  it("refuses a second install while one runs, and is free again once that one ends", async () => {
    const slot = installSlot();
    let finish!: (value: string) => void;
    const first = slot.run(() => new Promise<string>((resolve) => { finish = resolve; }));
    expect(slot.busy()).toBe(true);
    let ran = false;
    await expect(slot.run(async () => { ran = true; })).rejects.toThrow("Another install is in progress");
    expect([ran, slot.busy()]).toEqual([false, true]);
    finish("done");
    expect(await first).toBe("done");
    expect(slot.busy()).toBe(false);
    expect(await slot.run(async () => "next")).toBe("next");
  });

  it.each<[string, () => Promise<never>]>([
    ["fails later", () => Promise.reject(new Error("no disk"))],
    ["throws at once", () => { throw new Error("no disk"); }],
  ])("is free again after an install that %s", async (_how, action) => {
    const slot = installSlot();
    await expect(slot.run(action)).rejects.toThrow("no disk");
    expect(slot.busy()).toBe(false);
    expect(await slot.run(async () => "next")).toBe("next");
  });
});
