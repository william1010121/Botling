// electron-builder's configuration for Botling 3. `npm run dist:mac` (scripts/package.mjs)
// builds out/ first, then this. The package script always passes `publish: "never"`: nothing is uploaded from
// here (the release workflow does that). The `publish` provider below (channel: v<major of package.json>, from
// release-channel.cjs: "v3" for 3.x, "v4" for 4.x) makes electron-builder write v<major>-mac.yml next to the
// installers and app-update.yml into the app, which is what electron-updater
// (src/main/updates.ts) reads from GitHub Releases.
//
// Signing is decided by the environment, so a machine without certificates still builds:
//   - macOS: CSC_LINK (+ CSC_KEY_PASSWORD) or CSC_NAME name a Developer ID Application certificate →
//     signed with it under the hardened runtime (build/entitlements.mac.plist), and notarized when
//     APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER, or APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD +
//     APPLE_TEAM_ID, or APPLE_KEYCHAIN + APPLE_KEYCHAIN_PROFILE are set. Without a certificate: ad-hoc
//     ("-"), no hardened runtime (ad-hoc + hardened runtime fails library validation), no notarization.
const { join } = require("node:path");
const { releaseChannel } = require("./release-channel.cjs");

const env = process.env;
const appId = "io.github.william1010121.Botling3";
// The update channel of this build, from the package major (one rule, shared with release-check.mjs and src/main/updates.ts).
const channel = releaseChannel(require("./package.json").version);
if (!channel) throw new Error("package.json has no version to take the update channel from");
const macCertificate = Boolean(env.CSC_LINK || env.CSC_NAME);
const notarize = macCertificate && Boolean(
  (env.APPLE_API_KEY && env.APPLE_API_KEY_ID && env.APPLE_API_ISSUER)
  || (env.APPLE_ID && env.APPLE_APP_SPECIFIC_PASSWORD && env.APPLE_TEAM_ID)
  || (env.APPLE_KEYCHAIN && env.APPLE_KEYCHAIN_PROFILE),
);
const assets = join(__dirname, "..", "Assets");
/** Which commit a build was made from, for developer mode's install card (1.x's CCBGitCommit / CCBGitDirty). */
function gitInfo() {
  const { execFileSync } = require("node:child_process");
  const git = (args) => { try { return execFileSync("git", ["-C", __dirname, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return null; } };
  const commit = git(["rev-parse", "HEAD"]);
  // Dirty: a tracked change anywhere, or an untracked file where the build reads (desktop/ and Web/: a new folder in
  // builtin-plugins/ ships without any tracked change). Untracked files elsewhere (a root node_modules/) ship nothing.
  const dirty = git(["status", "--porcelain", "--untracked-files=no"]) || git(["status", "--porcelain", "--untracked-files=normal", "--", ".", "../Web"]);
  return commit ? { BotlingGitCommit: commit, BotlingGitDirty: dirty ? "1" : "0" } : {};
}

/** @type {import("electron-builder").Configuration} */
module.exports = {
  appId,
  productName: "Botling 3",
  copyright: "Copyright © 2026 william1010121",
  directories: { output: env.BOTLING_DIST_DIR || join(__dirname, "dist"), buildResources: join(__dirname, "build") },
  // Everything the app runs is bundled into out/ by build.mjs (main-v3, preload, core, server, plugin host,
  // renderer); no node_modules, no source maps, no test fixtures.
  // The built-in plugins go beside app.asar instead (below), where bots can read them.
  files: ["package.json", "out/**/*", "!out/**/*.map", "!out/builtin-plugins/**/*", "!out/common-skills/**/*", "!out/chat-visual/**/*", "!out/satellite/**/*", "!node_modules/**/*"],
  // The first-party plugins (ccb-latex, botling.cards, botling.chat-extras, botling.design, ...): read-only, Resources/builtin-plugins.
  extraResources: [
    { from: "out/builtin-plugins", to: "builtin-plugins" },
    { from: "out/common-skills", to: "common-skills" },
    // The chat diagram worker and the fonts/wasm it reads beside itself (build.mjs buildChatVisual, src/main/chat-diagram.ts).
    { from: "out/chat-visual", to: "chat-visual" },
    // The satellite bundle (satellite.tgz + version, scripts/pack-satellite.mjs, packed by scripts/package.mjs after the
    // build): what Settings → Satellites installs on a Linux satellite (src/server/satellites/bundle-source.ts).
    { from: "out/satellite", to: "satellite" },
  ],
  asar: true,
  // Electron's zip comes from (and is kept in) this cache, never ~/Library/Caches (the package script sets it).
  electronDownload: { cache: env.ELECTRON_CACHE || env.electron_config_cache || join(__dirname, ".cache", "electron") },
  npmRebuild: false,
  nodeGypRebuild: false,
  buildDependenciesFromSource: false,
  extraMetadata: { main: "out/main-v3/main.cjs", appId },
  publish: [{ provider: "github", owner: "william1010121", repo: "Botling", releaseType: "release", channel }],
  // Electron's fuses, flipped in the binary before it is signed (https://www.electronjs.org/docs/latest/tutorial/fuses).
  electronFuses: {
    runAsNode: false, // the plugin host is a utility process; botlingd is `--botlingd`; Maintainer's check is `--check-plugin`
    enableCookieEncryption: true, // the web AIs' sign-ins are encrypted with the OS keychain's key
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    loadBrowserProcessSpecificV8Snapshot: false,
    grantFileProtocolExtraPrivileges: false, // the app serves its pages from app://, never file://
  },
  mac: {
    target: [{ target: "zip", arch: ["arm64"] }, { target: "dmg", arch: ["arm64"] }],
    category: "public.app-category.developer-tools",
    icon: join(assets, "AppIcon.icns"),
    darkModeSupport: true,
    minimumSystemVersion: "13.0",
    identity: macCertificate ? undefined : "-",
    // Ad-hoc only: Electron Framework's Resources hold ~225 .pak/.dat/.bin data files and no code. The
    // framework's own seal covers them, so signing each one separately (twice, through Versions/A and
    // Versions/Current) only added ~40 s to every local package. Certificate builds are unchanged.
    signIgnore: macCertificate ? undefined : ["/Electron Framework\\.framework/(Versions/[^/]+/)?Resources/"],
    hardenedRuntime: macCertificate,
    entitlements: macCertificate ? join(__dirname, "build", "entitlements.mac.plist") : undefined,
    entitlementsInherit: macCertificate ? join(__dirname, "build", "entitlements.mac.plist") : undefined,
    gatekeeperAssess: false,
    notarize,
    extendInfo: { NSHumanReadableCopyright: "Copyright © 2026 william1010121", ...gitInfo() },
  },
  dmg: {
    // package.mjs ad-hoc signs the container when there is no certificate.
    sign: macCertificate,
    // Updates come from the ZIP (v<major>-mac.yml); the DMG is only for the first install.
    writeUpdateInfo: false,
    contents: [{ x: 150, y: 180, type: "file" }, { x: 450, y: 180, type: "link", path: "/Applications" }],
  },
  // One architecture per build machine (no arch list): node-pty (the terminal plugin) has no Linux prebuild and is
  // compiled by `npm ci` for the machine it runs on, so arm64 is built on an arm64 runner.
  linux: {
    target: [{ target: "AppImage" }, { target: "deb" }],
    icon: join(assets, "AppIcon.png"),
    category: "Development",
    maintainer: "william1010121",
    synopsis: "Bots that work in your projects",
    description: "Botling 3: bots that work in your projects.",
    executableName: "botling3",
  },
  // Setting `depends` replaces electron-builder's default list, so that list (26.17.0, FpmTarget.getDefaultDepends) is
  // repeated here, plus libgbm1 and ALSA, without which the app does not start on a minimal system. Ubuntu 24.04 and
  // Debian 13 renamed libasound2 to libasound2t64, and apt refuses the old name there (several packages provide it). The
  // other renamed ones (libgtk-3-0, libatspi2.0-0) have a single provider, so their old names still resolve.
  deb: {
    depends: [
      "libgtk-3-0", "libnotify4", "libnss3", "libxss1", "libxtst6", "xdg-utils", "libatspi2.0-0", "libuuid1", "libsecret-1-0",
      "libgbm1", "libasound2t64 | libasound2",
    ],
  },
  // electron-builder's default puts `--no-sandbox` in the AppImage's desktop entry, so a menu launch would never have the
  // sandbox. Its AppRun still adds the switch itself where user namespaces are restricted.
  appImage: { executableArgs: [] },
  artifactName: "Botling-3-${version}-${os}-${arch}.${ext}",
};
