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

/**
 * The text with `//` and block comments blanked to spaces (newlines kept, so line numbers and offsets stay the same).
 * Quotes (", ', `) are skipped so a `//` inside a string stays; a template literal is read to its closing backtick without
 * looking at `${}` nesting, and a regex literal is not recognised (an unbalanced quote inside one can confuse it).
 */
export function stripComments(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (c === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") { out += " "; i++; }
    } else if (c === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end === -1 ? text.length : end + 2;
      for (; i < stop; i++) out += text[i] === "\n" ? "\n" : " ";
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== c && !(c !== "`" && text[j] === "\n")) j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** The file with exactly this repo-relative path, or undefined. */
export function fileAt(files, p) {
  return files.find((f) => f.path === p);
}

/**
 * The files for which `test(path)` holds, as `{ path, text, raw }` (`text` is comment-stripped, `raw` the file as is).
 * For code that may live in one file today and move into its neighbours tomorrow (App.tsx and renderer/app/*): a check
 * then looks across the group instead of naming one file.
 */
export function groupOf(files, test) {
  return files.filter((f) => test(f.path)).map((f) => ({ path: f.path, text: stripComments(f.text), raw: f.text }));
}

/** Index of the `close` that matches the `open` at `openAt` (same-kind nesting only, no string awareness), or -1. */
export function matching(text, openAt, open = "{", close = "}") {
  let depth = 0;
  for (let i = openAt; i < text.length; i++) {
    if (text[i] === open) depth++;
    else if (text[i] === close && --depth === 0) return i;
  }
  return -1;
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

/** Result helpers. A rule returns `{ counts: { key: number }, violations: [{ key, file, line, message }], pending?: [{ card, key, file, line, message }], advice?: [...] }`. */
export function makeResult() {
  const counts = Object.create(null);
  const violations = [];
  const pending = [];
  return {
    counts,
    violations,
    add(key, file, line, message) {
      counts[key] = (counts[key] ?? 0) + 1;
      violations.push({ key, file, line, message });
    },
    /** A finding that is reported but does not fail: the code is being moved by `card` (see "pending" in the README). */
    addPending(card, key, file, line, message) {
      pending.push({ card, key, file, line, message });
    },
    /** `add`, except keys in `pendingMap` ({ key: card }) go to `addPending`. Delete a map entry to make that check fail again. */
    router(pendingMap) {
      return (key, file, line, message) => (Object.hasOwn(pendingMap, key) ? this.addPending(pendingMap[key], key, file, line, message) : this.add(key, file, line, message));
    },
    done(extra = {}) {
      return { counts: { ...counts }, violations, pending, ...extra };
    },
  };
}
