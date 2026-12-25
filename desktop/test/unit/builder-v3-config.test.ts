import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chatVisualDir } from "../../src/main/chat-diagram";

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(here, "../..");
const configPath = join(desktopRoot, "electron-builder.config.cjs");
const packageScriptPath = join(desktopRoot, "scripts/package.mjs");

const req = createRequire(import.meta.url);
const savedDistDir = process.env.BOTLING_DIST_DIR;

function loadFreshConfig(): Record<string, any> {
  delete req.cache[configPath];
  return req(configPath);
}

afterEach(() => {
  if (savedDistDir === undefined) delete process.env.BOTLING_DIST_DIR;
  else process.env.BOTLING_DIST_DIR = savedDistDir;
  delete req.cache[configPath];
});

describe("Botling 3 unified electron-builder config", () => {
  it("configures Botling 3 appId, productName, main-v3 entry, v3 channel, clean DMG, and hardened fuses", () => {
    delete process.env.BOTLING_DIST_DIR;
    const cfg = loadFreshConfig();

    expect(cfg.appId).toBe("io.github.william1010121.Botling3");
    expect(cfg.productName).toBe("Botling 3");
    expect(cfg.artifactName).toBe("Botling-3-${version}-${os}-${arch}.${ext}");
    expect(cfg.extraMetadata).toMatchObject({ main: "out/main-v3/main.cjs", appId: "io.github.william1010121.Botling3" });
    expect(cfg.directories.output).toBe(join(desktopRoot, "dist"));

    expect(Array.isArray(cfg.publish)).toBe(true);
    expect(cfg.publish).toHaveLength(1);
    // The channel is v<major of package.json> (release-channel.cjs): 3.x writes v3-mac.yml, 4.x writes v4-mac.yml.
    const major = JSON.parse(readFileSync(join(desktopRoot, "package.json"), "utf8")).version.split(".")[0];
    expect(cfg.publish[0]).toMatchObject({ provider: "github", owner: "william1010121", repo: "Botling", releaseType: "release", channel: `v${major}` });

    expect(cfg.electronFuses).toMatchObject({
      runAsNode: false,
      enableCookieEncryption: true,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      enableEmbeddedAsarIntegrityValidation: true,
      onlyLoadAppFromAsar: true,
      loadBrowserProcessSpecificV8Snapshot: false,
      grantFileProtocolExtraPrivileges: false,
    });

    expect(cfg.dmg.contents).toContainEqual({ x: 450, y: 180, type: "link", path: "/Applications" });
    expect(cfg.dmg.contents.map((item: Record<string, any>) => item.name)).not.toContain("DEV-TRIAL.md");
    expect(cfg.dmg.contents.map((item: Record<string, any>) => item.name)).not.toContain("Launch Dev Trial.command");
    expect(cfg.dmg.writeUpdateInfo).toBe(false);

    // 2.x mobile/dist extraResource is retired; builtin-plugins and common-skills stay, and the chat diagram worker ships beside them,
    // as does the Linux satellite bundle Settings → Satellites installs (9e4a0540b).
    expect(cfg.extraResources).toEqual([
      { from: "out/builtin-plugins", to: "builtin-plugins" }, { from: "out/common-skills", to: "common-skills" }, { from: "out/chat-visual", to: "chat-visual" },
      { from: "out/satellite", to: "satellite" },
    ]);
    expect(cfg.files).toContain("!out/chat-visual/**/*");
    expect(cfg.files).toContain("!out/satellite/**/*");
    expect(cfg.win).toBeUndefined();
    expect(cfg.nsis).toBeUndefined();
    expect(cfg.linux).toMatchObject({ target: [{ target: "AppImage" }, { target: "deb" }], executableName: "botling3" });
    // Not electron-builder's default ["--no-sandbox"] in the AppImage's desktop entry (AppRun adds it only where needed).
    expect(cfg.appImage).toEqual({ executableArgs: [] });
    // Without these two the .deb's app does not start on a minimal system; libasound2 is libasound2t64 on newer releases.
    expect(cfg.deb.depends).toEqual(expect.arrayContaining(["libgbm1", "libasound2t64 | libasound2", "libgtk-3-0"]));
  });

  it("points extraMetadata.main at the file build.mjs writes for main-v3", () => {
    const cfg = loadFreshConfig();
    const buildMjs = readFileSync(join(desktopRoot, "build.mjs"), "utf8");

    expect(cfg.extraMetadata.main).toBe("out/main-v3/main.cjs");
    expect(buildMjs).toContain("buildMainV3");
    expect(buildMjs).toContain(cfg.extraMetadata.main);
  });

  it("respects BOTLING_DIST_DIR for output", () => {
    delete process.env.BOTLING_DIST_DIR;
    expect(loadFreshConfig().directories.output).toBe(join(desktopRoot, "dist"));

    process.env.BOTLING_DIST_DIR = "/tmp/botling-test-dist";
    expect(loadFreshConfig().directories.output).toBe("/tmp/botling-test-dist");
  });

  it("package.json points at main-v3, drops botlingDevTrial, and keeps the macOS and Linux packaging scripts", () => {
    const pkg = JSON.parse(readFileSync(join(desktopRoot, "package.json"), "utf8"));
    expect(pkg.main).toBe("out/main-v3/main.cjs");
    expect(pkg.botlingDevTrial).toBeUndefined();
    expect(pkg.scripts["dist:mac"]).toBe("node scripts/package.mjs --mac");
    expect(pkg.scripts["dist:dir"]).toBe("node scripts/package.mjs --dir");
    expect(pkg.scripts["dist:win"]).toBeUndefined();
    expect(pkg.scripts["dist:linux"]).toBe("node scripts/package.mjs --linux");
  });

  it("a Botling 3 release build requires a stable 3.x.y package.json version; local builds are not gated", async () => {
    const { assertV3ReleaseVersion } = await import(pathToFileURL(packageScriptPath).href);
    const release = { BOTLING_RELEASE_BUILD: "1" };
    expect(() => assertV3ReleaseVersion(["--mac"], release, "2.6.0")).toThrow(/stable 3\.x\.y/);
    expect(() => assertV3ReleaseVersion(["--mac"], release, "3.0.0-beta.1")).toThrow(/stable 3\.x\.y/);
    expect(() => assertV3ReleaseVersion(["--mac"], release, "3.2")).toThrow(/stable 3\.x\.y/);
    expect(() => assertV3ReleaseVersion(["--mac"], release, "3.2.3")).not.toThrow();
    expect(() => assertV3ReleaseVersion(["--v3", "--mac"], release, "3.2.3")).not.toThrow();
    // Local developer builds keep working without BOTLING_RELEASE_BUILD=1.
    expect(() => assertV3ReleaseVersion(["--dir"], {}, "3.0.0-dev.1")).not.toThrow();
  });
});

describe("where main looks for the chat diagram worker (chatVisualDir)", () => {
  it("is the folder electron-builder ships it to when packaged, and the folder it ships from in a dev run", () => {
    delete process.env.BOTLING_DIST_DIR;
    const shipped = (loadFreshConfig().extraResources as { from: string; to: string }[]).filter((entry) => entry.from === "out/chat-visual");
    expect(shipped).toHaveLength(1);
    const resourcesPath = join("/Applications", "Botling 3.app", "Contents", "Resources");
    // packaged: main's root is Resources/app.asar, the worker sits beside it under the extraResource's `to`
    const packaged = chatVisualDir({ isPackaged: true, resourcesPath, root: join(resourcesPath, "app.asar") });
    expect(packaged).toBe(join(resourcesPath, shipped[0]!.to));
    expect(packaged).toBe(join(resourcesPath, "chat-visual"));
    // dev: the same folder build.mjs writes and electron-builder ships from, under the desktop folder
    const dev = chatVisualDir({ isPackaged: false, resourcesPath, root: desktopRoot });
    expect(dev).toBe(join(desktopRoot, shipped[0]!.from));
    expect(dev).toBe(join(desktopRoot, "out", "chat-visual"));
  });
});
