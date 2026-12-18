// Regenerates src/core/agent/codex-generated/ from the installed Codex CLI (card E17a).
//   node scripts/codex-gen-types.mjs            write the directory (replaced as a whole) and its VERSION / types-version.ts stamp
//   node scripts/codex-gen-types.mjs --check    generate into a temp folder and compare with the committed files; exit 1 on a difference
//   CODEX_BIN=/path/to/codex node scripts/codex-gen-types.mjs      use this binary instead of `codex` on PATH
//
// The output is bound to the Codex version that wrote it (`VERSION`). It includes the experimental part (`--experimental`):
// `dynamicTools` on `thread/start` exists only there. Nothing in the directory is edited by hand; to change it, upgrade
// Codex and run this script again. No dependency, no network: the CLI writes the files itself.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const TARGET = resolve(here, "..", "src", "core", "agent", "codex-generated");
const codex = process.env.CODEX_BIN || "codex";

// One file the generator must write: if the protocol is reshaped so it vanishes, stop instead of committing a hollow tree.
const SENTINELS = ["ClientRequest.ts", "ServerNotification.ts", "ServerRequest.ts", "v2/ThreadStartParams.ts", "v2/DynamicToolSpec.ts"];

function run(args) {
  const r = spawnSync(codex, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (r.error) throw new Error(`cannot run \`${codex} ${args.join(" ")}\`: ${r.error.message} (set CODEX_BIN)`);
  if (r.status !== 0) throw new Error(`\`${codex} ${args.join(" ")}\` exited ${r.status}: ${(r.stderr || r.stdout).trim().slice(0, 500)}`);
  return r.stdout.trim();
}

/** "codex-cli 0.172.0" -> "0.172.0" (the whole line when it has another shape). */
export function versionOf(line) {
  return /^codex-cli\s+(\S+)$/.exec(line)?.[1] ?? line;
}

/** Every file under `dir` as a sorted list of paths relative to it, with `/` separators. */
function listFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p).split("\\").join("/"));
    }
  };
  walk(dir);
  return out;
}

function generateInto(dir) {
  run(["app-server", "generate-ts", "--experimental", "--out", dir]);
  for (const sentinel of SENTINELS) {
    if (!existsSync(join(dir, sentinel))) throw new Error(`generated output has no ${sentinel}: the Codex protocol layout changed, review before committing`);
  }
  const version = versionOf(run(["--version"]));
  writeFileSync(join(dir, "VERSION"), `${version}\n`);
  // The same stamp as code, so a test (or later product code) imports it instead of reading a file. Not `version.ts`: on a
  // case-insensitive disk (macOS) an import of `./version` finds `VERSION` first and parses "0.172.0" as code.
  writeFileSync(join(dir, "types-version.ts"), `// Written by scripts/codex-gen-types.mjs; do not edit by hand.\nexport const CODEX_TYPES_VERSION = ${JSON.stringify(version)};\n`);
}

/** Differences between two generated trees (`VERSION` and `types-version.ts` included), as readable lines. */
function diff(a, b) {
  const left = listFiles(a);
  const right = new Set(listFiles(b));
  const lines = [];
  for (const f of left) {
    if (!right.has(f)) lines.push(`removed  ${f}`);
    else if (readFileSync(join(a, f), "utf8") !== readFileSync(join(b, f), "utf8")) lines.push(`changed  ${f}`);
  }
  for (const f of right) if (!left.includes(f)) lines.push(`added    ${f}`);
  return lines;
}

function main() {
  const check = process.argv.includes("--check");
  const unknown = process.argv.slice(2).filter((a) => a !== "--check");
  if (unknown.length) throw new Error(`unknown argument: ${unknown.join(" ")}`);
  // Beside the target (same parent) so the final rename never crosses a volume.
  const staging = mkdtempSync(join(dirname(TARGET), ".codex-generated-"));
  try {
    // The README is written by hand and kept: carry it into the new tree before comparing or swapping.
    generateInto(join(staging, "tree"));
    const readme = join(TARGET, "README.md");
    if (existsSync(readme)) writeFileSync(join(staging, "tree", "README.md"), readFileSync(readme));
    if (check) {
      const lines = existsSync(TARGET) ? diff(TARGET, join(staging, "tree")) : ["missing   (the directory does not exist)"];
      if (lines.length) {
        console.error(`codex-generated differs from \`${codex}\` ${versionOf(run(["--version"]))}: ${lines.length} file(s)\n${lines.slice(0, 40).join("\n")}`);
        process.exitCode = 1;
      } else console.log("codex-generated is up to date");
      return;
    }
    rmSync(TARGET, { recursive: true, force: true });
    renameSync(join(staging, "tree"), TARGET);
    console.log(`codex-generated written (${listFiles(TARGET).length} files, Codex ${readFileSync(join(TARGET, "VERSION"), "utf8").trim()})`);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`codex-gen-types: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}
