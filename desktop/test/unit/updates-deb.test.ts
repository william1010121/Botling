// A Linux .deb's check with the real electron-updater (6.8.11 `DebUpdater` + `GitHubProvider`), driven by
// src/main/updates.ts against a fake feed: it finds a newer release on its channel, reads the Linux feed file, and
// offers the release page instead of a download. No network, no Electron.
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Updater, updateChannel, type UpdaterLike, type UpdaterOptions } from "../../src/main/updates";

const req = createRequire(import.meta.url);
/** The real class, with the seams this test replaces. */
type RealDeb = UpdaterLike & { logger: unknown; httpExecutor: unknown; _testOnlyOptions: unknown; setFeedURL(options: object): void };
const { DebUpdater } = req("electron-updater/out/DebUpdater") as { DebUpdater: new (options: null, app: object) => RealDeb };

const atom = (tags: string[]) => `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom">${tags.map((tag) => `<entry><id>tag:github.com,2008:Repository/1/${tag}</id><link rel="alternate" type="text/html" href="https://github.com/o/r/releases/tag/${tag}"/><title>${tag}</title><content type="html">notes</content></entry>`).join("")}</feed>`;
const feedFile = (version: string) => ["AppImage", "deb"].reduce((text, kind) => `${text}  - url: Botling-3-${version}-linux-amd64.${kind}\n    sha512: abc\n    size: 1\n`, `version: ${version}\nfiles:\n`) + `path: Botling-3-${version}-linux-amd64.AppImage\nsha512: abc\nreleaseDate: '2027-01-02T00:00:00.000Z'\n`;

let data: string | null = null;
afterEach(() => { if (data) rmSync(data, { recursive: true, force: true }); data = null; });

function deb(current: string, tags: string[]) {
  data = mkdtempSync(join(tmpdir(), "deb-update-"));
  const requested: string[] = [];
  const real = new DebUpdater(null, { version: current, name: "botling3", isPackaged: true, userDataPath: data, baseCachePath: data, appUpdateConfigPath: join(data, "app-update.yml"), whenReady: async () => {}, onQuit: () => {}, quit: () => {}, relaunch: () => {} });
  real.logger = null;
  real.httpExecutor = {
    request: async (options: { path: string }) => {
      requested.push(options.path.split("?")[0]!);
      return options.path.includes(".atom") ? atom(tags) : feedFile(/download\/v([\d.]+)-v\d+\//.exec(options.path)![1]!);
    },
  };
  real._testOnlyOptions = { platform: "linux" };
  real.setFeedURL({ provider: "github", owner: "o", repo: "r", channel: updateChannel(current) });
  let saved: ReturnType<UpdaterOptions["load"]> = null;
  const updater = new Updater({ current, channel: updateChannel(current), updater: real, by: "page", enabled: async () => true, load: () => saved, save: (state) => { saved = state; }, now: () => 1 });
  return { updater, requested };
}

describe("a Linux .deb's update check, with the real electron-updater", () => {
  it("finds the newer release on its channel and offers its page, never a download", async () => {
    const { updater, requested } = deb("4.0.0", ["v4.0.1-v4", "v4.0.0-v4", "v3.2.2-v3"]);
    const view = await updater.check(true);
    expect(view).toMatchObject({ checkError: null, noRelease: false, updateBy: "page", newer: { version: "4.0.1" } });
    expect(requested.at(-1)).toMatch(/^\/o\/r\/releases\/download\/v4\.0\.1-v4\/v4-linux(-arm64)?\.yml$/);
    expect(updater.releasePage()).toBe("https://github.com/william1010121/Botling/releases/tag/v4.0.1-v4");
    await expect(updater.download()).rejects.toThrow(/\.deb/);
  });
  it("says the newest is the newest, and that a channel without a release has none", async () => {
    expect(await deb("4.0.1", ["v4.0.1-v4"]).updater.check(true)).toMatchObject({ newer: null, checkError: null, noRelease: false, checkedAt: 1 });
    rmSync(data!, { recursive: true, force: true });
    expect(await deb("4.0.0", ["v3.2.2-v3", "v2.6.0"]).updater.check(true)).toMatchObject({ newer: null, noRelease: true, checkedAt: null });
    rmSync(data!, { recursive: true, force: true });
    expect(await deb("4.0.0", []).updater.check(true)).toMatchObject({ newer: null, noRelease: true, checkedAt: null });
  });
});
