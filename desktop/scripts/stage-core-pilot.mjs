import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

export const corePilotPlugins = [
  "botling.board", "botling.cards", "botling.catchup", "botling.design",
  "botling.note", "botling.orchestration", "design-duel-pilot", "report", "research-os",
];

const nodeVersion = "v24.23.0";
const nodeHashes = new Map([
  ["arm64", "fceeebf57c1f4f18aa6aa92114e60e3a55fa8a31210fffac52a2886b24a957c6"],
  ["x64", "fea7684ed898b204119a840a8283e7062eb61c5a185c1965996d2ebfc36ef666"],
]);

export function stageCorePilot(desktop) {
  const expected = nodeHashes.get(process.arch);
  if (process.platform !== "darwin" || !expected) throw new Error("Core pilot packaging needs an arm64 or x64 Mac.");
  const source = resolve(desktop, "..", "core-v5");
  const stage = join(desktop, "out", "core-runtime");
  const cache = join(desktop, ".cache", "core-pilot");
  const distribution = `node-${nodeVersion}-darwin-${process.arch}`;
  const archive = join(cache, distribution + ".tar.gz");
  mkdirSync(cache, { recursive: true });
  function valid() {
    try { return createHash("sha256").update(readFileSync(archive)).digest("hex") === expected; }
    catch (error) { if (error.code === "ENOENT") return false; throw error; }
  }
  if (!valid()) {
    execFileSync("/usr/bin/curl", ["--fail", "--silent", "--show-error", "--location",
      "--output", archive, `https://nodejs.org/dist/${nodeVersion}/${distribution}.tar.gz`], { stdio: "inherit" });
    if (!valid()) throw new Error("Core pilot Node download failed its SHA-256 check.");
  }
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  execFileSync("/usr/bin/tar", ["-xzf", archive, "-C", stage, "--strip-components", "1",
    `${distribution}/bin/node`, `${distribution}/LICENSE`]);
  for (const path of ["package.json", "package-lock.json", "src"]) {
    cpSync(join(source, path), join(stage, path), { recursive: true });
  }
  cpSync(join(desktop, "out", "notes", "launch.mjs"), join(stage, "note-launch.mjs"));
  for (const id of corePilotPlugins) {
    cpSync(join(source, "plugins", id), join(stage, "plugins", id), { recursive: true });
  }
  execFileSync("/usr/bin/env", ["npm", "ci", "--omit=dev", "--no-audit", "--no-fund"], {
    cwd: stage, stdio: "inherit",
  });
}
