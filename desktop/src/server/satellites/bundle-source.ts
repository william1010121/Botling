// Where this build's satellite bundle is (card R-ship): scripts/pack-satellite.mjs writes `satellite.tgz` + `version`
// into `out/satellite/` (scripts/package.mjs packs it after the build, `npm run pack:satellite` in a checkout), and
// electron-builder copies that folder beside app.asar as `Resources/satellite` (electron-builder.config.cjs).
//
// Guards (each with a test in test/unit/satellite-bundle-source.test.ts):
// - The packaged app reads only `<resourcesPath>/satellite`, a checkout only `<outDir>/satellite`; nothing from the
//   environment or the data folder chooses another bundle.
// - Fail closed: a missing, linked, oversized or unparsable `version` gives no version (setup is refused before a run
//   starts); a tgz that does not hash to its version fails the run with kind "bundle" before anything is sent
//   (readBundle checks it), each as one clean line.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { InstallError, parseBundleVersion, readBundle, type SatelliteBundle } from "./install";

/** The folder name, under out/ and under the app's Resources. */
export const SATELLITE_BUNDLE_FOLDER = "satellite";
const VERSION_MAX = 4096;

export interface BundleWhere {
  /** The packaged app (botlingd started by the app from app.asar). */
  packaged: boolean;
  /** process.resourcesPath of the packaged app (absent under plain Node). */
  resourcesPath?: string | undefined;
  /** The built out/ folder (a checkout's `desktop/out`). */
  outDir: string;
}

/** The folder this build's bundle is in, or null when there is none to look in (a packaged app without Resources). */
export function satelliteBundleDir(where: BundleWhere): string | null {
  if (where.packaged) return where.resourcesPath ? join(where.resourcesPath, SATELLITE_BUNDLE_FOLDER) : null;
  return join(where.outDir, SATELLITE_BUNDLE_FOLDER);
}

const NO_BUNDLE = (dir: string | null) => (dir
  ? `This build carries no satellite bundle in ${dir} (a checkout makes it with \`npm run pack:satellite\`; a packaged app has it in Resources/satellite).`
  : "This build carries no satellite bundle (the packaged app's Resources folder is unknown).");

// eslint-disable-next-line no-control-regex
const clean = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 600);

/** The bundle's `<package version>+<sha256>` from its `version` file only (cheap: the tgz is not read), or null. */
export function bundleVersionAt(dir: string | null): string | null {
  if (!dir) return null;
  let fd: number;
  try {
    // CS-17: a link or a FIFO in place of the file is refused (O_NOFOLLOW, O_NONBLOCK, then fstat).
    fd = openSync(join(dir, "version"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > VERSION_MAX) return null;
    const bytes = Buffer.alloc(st.size);
    let at = 0;
    while (at < bytes.length) {
      const n = readSync(fd, bytes, at, bytes.length - at, at);
      if (n === 0) break;
      at += n;
    }
    const version = bytes.subarray(0, at).toString("utf8").trim();
    parseBundleVersion(version);
    return version;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Why setup cannot start with this build's bundle (one clean line), or null when its version file is usable. */
export function bundleRefusal(dir: string | null): string | null {
  return bundleVersionAt(dir) === null ? NO_BUNDLE(dir) : null;
}

/** The whole bundle, hash-checked (readBundle); throws InstallError("bundle") with one clean line. */
export function loadSatelliteBundle(dir: string | null): SatelliteBundle {
  if (!dir || bundleVersionAt(dir) === null) throw new InstallError("bundle", NO_BUNDLE(dir));
  try {
    return readBundle(dir);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new InstallError("bundle", clean(`This build's satellite bundle is not usable: ${message}`));
  }
}
