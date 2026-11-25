// Builds Botling 2 or 3 for distribution, or an unpacked local Botling 4 candidate.
// `node scripts/package.mjs [--v3] [--mac|--win|--linux] [--dir]`
// `node scripts/package.mjs --v4 --dir`
// Bundles out/ and mobile/dist/ and invokes electron-builder. It never publishes.
// Signing: uses CSC_LINK/CSC_NAME when given. On local macOS builds (not CI, and without
// CSC_IDENTITY_AUTO_DISCOVERY=false), probes Keychain for a valid Developer ID Application certificate
// for Team FR6FXUQLQH (override with BOTLING_SIGN_TEAM_ID); if none matches, disables auto-discovery and
// falls back to ad-hoc. Notarizing happens only when Apple notary credentials are set (see release workflow).
//
// Caches stay beside the checkout unless set: electron-builder's (ELECTRON_BUILDER_CACHE) and
// Electron's downloads (electron_config_cache) default to desktop/.cache/, never ~/Library/Caches.
// When the development work drive is mounted (BOTLING_DEV_WORK_DIR, else /Volumes/My-SSD/botling-work;
// core/app-swap.ts's devWorkRoot) they go to its cache/ instead; unmounted, beside the checkout as before.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const desktop = join(dirname(fileURLToPath(import.meta.url)), "..");

export const DEFAULT_SIGN_TEAM_ID = "FR6FXUQLQH";
const DEVELOPER_ID_APPLICATION_PREFIX = "Developer ID Application: ";
const APPLE_CERTIFICATE_PREFIX_RE = /^(?:Developer ID (?:Application|Installer)|3rd Party Mac Developer (?:Application|Installer)):/;
const IDENTITY_LINE_RE = /^\s*\d+\)\s+[0-9A-Fa-f]{40}\s+"([^"\r\n]+)"\s*$/;
const TEAM_ID_RE = /^[A-Za-z0-9]{1,32}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SECURITY_FIND_IDENTITY_TIMEOUT_MS = 5_000;

export function resolveBuilderConfigPath(args = [], root = desktop) {
  const allowed = new Set(["--v3", "--v4", "--mac", "--win", "--linux", "--dir"]);
  if (args.some(arg => !allowed.has(arg))) throw new Error("Unrecognized packaging option.");
  if (args.includes("--v3") && args.includes("--v4")) throw new Error("Choose one packaging profile.");
  if (args.includes("--v4")) return join(root, "electron-builder.v4.config.cjs");
  return join(root, args.includes("--v3") ? "electron-builder.v3.config.cjs" : "electron-builder.config.cjs");
}

/** Parse `security find-identity -v -p codesigning` output and return the first valid
 * `Developer ID Application: ... (<teamId>)` identity name, or `null` if none matches. */
export function parseDeveloperIdIdentity(output, teamId = DEFAULT_SIGN_TEAM_ID) {
  if (typeof output !== "string" || typeof teamId !== "string") return null;
  const normalizedTeamId = teamId.trim();
  if (!TEAM_ID_RE.test(normalizedTeamId)) return null;
  const expectedSuffix = ` (${normalizedTeamId})`;
  for (const line of output.split(/\r?\n/)) {
    const match = IDENTITY_LINE_RE.exec(line);
    if (!match) continue;
    const identity = match[1];
    if (CONTROL_CHAR_RE.test(identity)) continue;
    if (!identity.startsWith(DEVELOPER_ID_APPLICATION_PREFIX)) continue;
    if (!identity.endsWith(expectedSuffix)) continue;
    const subject = identity.slice(DEVELOPER_ID_APPLICATION_PREFIX.length, -expectedSuffix.length).trim();
    if (!subject) continue;
    if (APPLE_CERTIFICATE_PREFIX_RE.test(subject)) continue;
    return identity;
  }
  return null;
}

/** Convert a `Developer ID Application: <name> (<team>)` identity into the `CSC_NAME` value
 * `electron-builder` expects (app-builder-lib rejects the `Developer ID Application:` prefix). */
export function toElectronBuilderCscName(identity) {
  if (typeof identity !== "string" || !identity.startsWith(DEVELOPER_ID_APPLICATION_PREFIX)) return null;
  const stripped = identity.slice(DEVELOPER_ID_APPLICATION_PREFIX.length).trim();
  return stripped && !APPLE_CERTIFICATE_PREFIX_RE.test(stripped) ? stripped : null;
}

/** Run macOS `/usr/bin/security find-identity -v -p codesigning` with a timeout; returns `null` on failure. */
export function findMacCodeSigningIdentities(timeoutMs = SECURITY_FIND_IDENTITY_TIMEOUT_MS, spawn = spawnSync) {
  try {
    const result = spawn("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], {
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (!result || result.error || result.status !== 0 || typeof result.stdout !== "string") return null;
    return result.stdout;
  } catch {
    return null;
  }
}

/** Decide how `package.mjs` configures macOS signing env vars before loading electron-builder's config. */
export function resolveMacSigningEnv(env = process.env, options = {}) {
  const {
    platform = process.platform,
    findIdentities = findMacCodeSigningIdentities,
  } = options;
  if (env.CSC_LINK || env.CSC_NAME) {
    return { mode: "explicit", detectedIdentity: null, envPatch: {} };
  }
  if (platform !== "darwin") {
    return { mode: "adhoc", detectedIdentity: null, envPatch: { CSC_IDENTITY_AUTO_DISCOVERY: "false" } };
  }
  if (env.CSC_IDENTITY_AUTO_DISCOVERY === "false" || env.CI === "true" || env.CI === "1") {
    return { mode: "adhoc", detectedIdentity: null, envPatch: { CSC_IDENTITY_AUTO_DISCOVERY: "false" } };
  }
  let output = null;
  try {
    output = findIdentities();
  } catch {
    output = null;
  }
  const rawTeamId = env.BOTLING_SIGN_TEAM_ID;
  const teamId = typeof rawTeamId === "string" && rawTeamId.trim() ? rawTeamId.trim() : DEFAULT_SIGN_TEAM_ID;
  const detectedIdentity = parseDeveloperIdIdentity(output, teamId);
  if (detectedIdentity) {
    return {
      mode: "local-certificate",
      detectedIdentity,
      envPatch: { CSC_NAME: toElectronBuilderCscName(detectedIdentity) },
    };
  }
  return { mode: "adhoc", detectedIdentity: null, envPatch: { CSC_IDENTITY_AUTO_DISCOVERY: "false" } };
}

/** A Botling 3 release build (BOTLING_RELEASE_BUILD=1, which the release workflow sets) must be told its version:
 * without BOTLING_V3_VERSION the v3 config stamps 3.0.0-beta.1, and one that differs from package.json would publish
 * a feed that no tag names. Throws; does nothing for 2.x or for a developer's local build. */
export function assertV3ReleaseVersion(args, env, packageVersion) {
  if (!args.includes("--v3") || env.BOTLING_RELEASE_BUILD !== "1") return;
  if (!/^3\.\d+\.\d+$/.test(packageVersion)) throw new Error(`A Botling 3 release needs a stable 3.x.y package version, got ${packageVersion}`);
  if (env.BOTLING_V3_VERSION !== packageVersion) {
    throw new Error(`A Botling 3 release build needs BOTLING_V3_VERSION=${packageVersion} (the package.json version); got ${env.BOTLING_V3_VERSION ?? "nothing"}, which would stamp the app with the config's default`);
  }
}

export async function runPackage(args = process.argv.slice(2)) {
  const configPath = resolveBuilderConfigPath(args);
  const candidate = args.includes("--v4");
  if (candidate && (!args.includes("--dir") || process.env.BOTLING_RELEASE_BUILD === "1")) {
    throw new Error("The Botling 4 candidate requires a local --dir build.");
  }
  assertV3ReleaseVersion(args, process.env, JSON.parse(readFileSync(join(desktop, "package.json"), "utf8")).version);
  const workDrive = (() => {
    const dir = process.env.BOTLING_DEV_WORK_DIR?.trim() || "/Volumes/My-SSD/botling-work";
    const volume = /^\/Volumes\/[^/]+/.exec(dir)?.[0];
    try {
      if (volume && statSync(volume).dev === statSync("/Volumes").dev) return null; // an empty mount point
      return dir.startsWith("/") && statSync(dir).isDirectory() ? dir : null;
    } catch { return null; }
  })();
  const caches = workDrive ? join(workDrive, "cache") : join(desktop, ".cache");
  process.env.ELECTRON_BUILDER_CACHE ||= join(caches, "electron-builder");
  process.env.electron_config_cache ||= join(caches, "electron");
  // Local macOS builds auto-detect a valid Developer ID Application certificate for Team FR6FXUQLQH
  // (override with BOTLING_SIGN_TEAM_ID) unless CSC_LINK/CSC_NAME is already set, CI is active, or
  // CSC_IDENTITY_AUTO_DISCOVERY=false. Without a match, keep auto-discovery off so unrelated certs are never used.
  const signing = candidate
    ? { detectedIdentity: null, envPatch: { CSC_IDENTITY_AUTO_DISCOVERY: "false" } }
    : resolveMacSigningEnv(process.env);
  Object.assign(process.env, signing.envPatch);
  if (signing.detectedIdentity) {
    console.log(`[package] signing with local certificate: ${signing.detectedIdentity}`);
  }
  for (const dir of [process.env.ELECTRON_BUILDER_CACHE, process.env.electron_config_cache]) mkdirSync(dir, { recursive: true });

  const built = spawnSync(process.execPath, [join(desktop, "build.mjs")], { cwd: desktop, stdio: "inherit" });
  if (built.status !== 0) process.exit(built.status ?? 1);

  // Build the browser client afresh; a failed mobile build must stop packaging too.
  const mobileBuilt = spawnSync(process.execPath, [join(desktop, "mobile/build.mjs")], { cwd: desktop, stdio: "inherit" });
  if (mobileBuilt.status !== 0) process.exit(mobileBuilt.status ?? 1);

  const { build, Platform } = await import("electron-builder");
  const platforms = [];
  if (args.includes("--mac")) platforms.push(Platform.MAC);
  if (args.includes("--win")) platforms.push(Platform.WINDOWS);
  if (args.includes("--linux")) platforms.push(Platform.LINUX);
  if (!platforms.length) platforms.push(Platform.current());
  const config = (await import(pathToFileURL(configPath).href)).default;
  // The config's targets (macOS: an arm64 zip and DMG), or with --dir only the unpacked app (for this machine's arch).
  const targets = new Map();
  for (const platform of platforms) {
    for (const [key, archs] of (args.includes("--dir") ? platform.createTarget("dir") : platform.createTarget())) targets.set(key, archs);
  }
  const files = await build({ targets, config, projectDir: desktop, publish: "never" });
  // electron-builder signs DMGs only with a certificate; keep the local container signed too.
  // No DMG blockmap is emitted (electron-updater uses the ZIP), so this cannot stale update metadata.
  if (process.platform === "darwin" && !process.env.CSC_LINK && !process.env.CSC_NAME) {
    for (const file of files.filter((file) => file.endsWith(".dmg"))) {
      const signed = spawnSync("/usr/bin/codesign", ["--force", "--sign", "-", file], { stdio: "inherit" });
      if (signed.status !== 0) process.exit(signed.status ?? 1);
    }
  }
  for (const file of files) console.log(`built ${file}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runPackage();
}
