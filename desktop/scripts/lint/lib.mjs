// Shared helpers for the mechanical checks (see docs/code-standards.md "Mechanical checks").
// Zero dependencies: Node built-ins only; the `typescript` package is loaded lazily by rules that need an AST.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SCOPE_PREFIXES = ["desktop/src/", "desktop/builtin-plugins/", "desktop/test/", "Web/src/", "Web/host/"];
export const SOURCE_EXT = /\.(?:[cm]?[jt]s|tsx|jsx)$/;

export function repoRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

/** All tracked, in-scope files as `{ path, text }` (path is repo-relative with `/`). Source files only. */
export function loadFiles(root = repoRoot()) {
  const out = execFileSync("git", ["ls-files", "-z", "--", ...SCOPE_PREFIXES], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  const files = [];
  for (const rel of out.toString("utf8").split("\0")) {
    if (!rel || !SOURCE_EXT.test(rel)) continue;
    let text;
    try {
      text = readFileSync(path.join(root, rel), "utf8");
    } catch {
      continue; // listed by git but deleted in the working tree
    }
    files.push({ path: rel, text });
  }
  return files;
}

export function lineOf(text, index) {
  let line = 1;
  for (let i = text.indexOf("\n"); i !== -1 && i < index; i = text.indexOf("\n", i + 1)) line++;
  return line;
}

export function isTestFile(p) {
  return /(^|\/)test\//.test(p) || /\.test\.[cm]?[jt]sx?$/.test(p) || /(^|\/)__tests__\//.test(p);
}

const IMPORT_RES = [
  /(?:^|[^\w.$])(?:import|export)\s[^;"'`]*?\bfrom\s*["']([^"'\n]+)["']/g,
  /(?:^|[^\w.$])import\s*["']([^"'\n]+)["']/g,
  /(?:^|[^\w.$])import\(\s*["']([^"'\n]+)["']\s*\)/g,
  /(?:^|[^\w.$])require\(\s*["']([^"'\n]+)["']\s*\)/g,
];

/** Module specifiers a file imports, with 1-based lines. Text scan: a specifier inside a string or comment can match too. */
export function importsOf(text) {
  if (!/\b(?:import|export|require)\b/.test(text)) return [];
  const found = [];
  const seen = new Set();
  for (const re of IMPORT_RES) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const specIndex = m.index + m[0].lastIndexOf(m[1]);
      if (seen.has(specIndex)) continue;
      seen.add(specIndex);
      found.push({ spec: m[1], line: lineOf(text, specIndex) });
    }
  }
  return found.sort((a, b) => a.line - b.line);
}

/** Repo-relative target of a relative specifier (no extension handling), or null for a bare/package specifier. */
export function resolveRelative(fromPath, spec) {
  if (!spec.startsWith(".")) return null;
  return path.posix.normalize(path.posix.join(path.posix.dirname(fromPath), spec));
}

/** Result helpers. A rule returns `{ counts: { key: number }, violations: [{ key, file, line, message }], advice?: [...] }`. */
export function makeResult() {
  const counts = Object.create(null);
  const violations = [];
  return {
    counts,
    violations,
    add(key, file, line, message) {
      counts[key] = (counts[key] ?? 0) + 1;
      violations.push({ key, file, line, message });
    },
    done(extra = {}) {
      return { counts: { ...counts }, violations, ...extra };
    },
  };
}
