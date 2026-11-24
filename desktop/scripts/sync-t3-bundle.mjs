// Deterministically syncs the prebuilt single-file ESM t3-providers bundle into desktop/vendor/t3/.
//   node scripts/sync-t3-bundle.mjs --from <t3-agent-kit-dir-or-dist> [--to <vendor-dir>]
//     [--repo <owner/repo>] [--branch <name>] [--commit <sha>] [--upstream-commit <sha>]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_REPO = "william1010121/t3-agent-kit";

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function tryGit(dir, args) {
  try {
    return execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

function readJsonIfExists(file) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function requireRegularNonEmptyFile(file, label) {
  if (!existsSync(file)) throw new Error(`Missing ${label}: ${file}`);
  const st = statSync(file);
  if (!st.isFile() || st.size === 0) throw new Error(`Invalid ${label} (must be a non-empty regular file): ${file}`);
  return st.size;
}

export function syncT3Bundle({
  from,
  to,
  repo,
  branch,
  commit,
  upstreamCommit,
}) {
  if (!from) throw new Error("--from <path> is required");
  const fromDir = resolve(from);
  const distDir = existsSync(join(fromDir, "dist", "t3-providers.mjs")) ? join(fromDir, "dist") : fromDir;
  const repoDir = distDir === fromDir ? dirname(fromDir) : fromDir;

  const srcMjs = join(distDir, "t3-providers.mjs");
  const srcDts = join(distDir, "t3-providers.d.ts");
  requireRegularNonEmptyFile(srcMjs, "t3-providers.mjs");
  requireRegularNonEmptyFile(srcDts, "t3-providers.d.ts");

  const destDir = resolve(to);
  const existing = readJsonIfExists(join(destDir, "MANIFEST.json")) ?? {};
  const upstreamJson = readJsonIfExists(join(repoDir, "upstream.json")) ?? {};

  mkdirSync(destDir, { recursive: true });
  const dstMjs = join(destDir, "t3-providers.mjs");
  const dstDts = join(destDir, "t3-providers.d.ts");
  cpSync(srcMjs, dstMjs);
  cpSync(srcDts, dstDts);

  const mjsBytes = statSync(dstMjs).size;
  const manifest = {
    repo: repo || existing.repo || DEFAULT_REPO,
    branch: branch || tryGit(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]) || existing.branch || "",
    commit: commit || tryGit(repoDir, ["rev-parse", "HEAD"]) || existing.commit || "",
    upstreamCommit:
      upstreamCommit ||
      (typeof upstreamJson.commit === "string" ? upstreamJson.commit : "") ||
      existing.upstreamCommit ||
      "",
    mjsSha256: sha256(dstMjs),
    dtsSha256: sha256(dstDts),
    mjsBytes,
  };

  writeFileSync(join(destDir, "MANIFEST.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

function main(argv) {
  const value = (flag) => {
    const i = argv.indexOf(flag);
    if (i < 0) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith("--")) throw new Error(`${flag} needs a value`);
    return v;
  };
  const here = dirname(fileURLToPath(import.meta.url));
  const from = value("--from");
  const to = value("--to") ?? resolve(here, "..", "vendor", "t3");
  const manifest = syncT3Bundle({
    from,
    to,
    repo: value("--repo"),
    branch: value("--branch"),
    commit: value("--commit"),
    upstreamCommit: value("--upstream-commit"),
  });
  console.log(`sync-t3-bundle: synced ${manifest.mjsBytes} bytes (sha256 ${manifest.mjsSha256.slice(0, 12)}) to ${resolve(to)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`sync-t3-bundle: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
