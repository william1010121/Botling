// Read-only Effect-4 / t3-providers import boundary gate (Botling 4 Phase 1B-1).
//   node scripts/check-t3-boundary.mjs [--root <repo>]
//
// Only files under desktop/src/core/agent/t3-bridge/** may import Effect 4, @t3-agent-kit/*,
// t3-providers.mjs, or vendor/t3. Every other source file under desktop/src/**, Web/src/**,
// and desktop/builtin-plugins/** fails this check on any static import, re-export, dynamic
// import(...), or require(...) / require.resolve(...) referencing them.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const CODE_EXT = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;
const SCANNED_ROOT = /^(?:desktop\/src|Web\/src|desktop\/builtin-plugins)\//;
const ALLOWED_BRIDGE = /^desktop\/src\/core\/agent\/t3-bridge\//;
const IGNORED_DIR = /(?:^|\/)(?:test|tests|__tests__|fixtures|node_modules|out|dist|\.bot|\.cache)\//;
const TEST_FILE = /\.(?:test|spec)\.[a-z]+$/;

const FORBIDDEN_PATTERNS = [
  /^effect(?:\/|$)/,
  /^@effect\//,
  /^@t3-agent-kit\//,
  /(?:^|\/)t3-providers(?:\.m?js|\.d\.ts)?(?:[?#]|$)/,
  /(?:^|\/)vendor\/t3(?:\/|$)/,
];

const REGEX_PREFIX_KEYWORDS = new Set([
  "return", "throw", "case", "typeof", "void", "delete", "in", "instanceof",
  "new", "of", "await", "yield", "else", "do", "export", "default",
]);

export function isScannedFile(relPath) {
  return (
    CODE_EXT.test(relPath) &&
    SCANNED_ROOT.test(relPath) &&
    !ALLOWED_BRIDGE.test(relPath) &&
    !IGNORED_DIR.test(relPath) &&
    !TEST_FILE.test(relPath)
  );
}

export function isForbiddenSpecifier(raw) {
  const spec = String(raw).trim();
  if (!spec) return false;
  return FORBIDDEN_PATTERNS.some((pattern) => pattern.test(spec));
}

function canStartRegex(prev, text, slashIndex) {
  if (slashIndex > 0 && text[slashIndex - 1] === "<") return false; // JSX closing tag </tag>
  if (!prev) return true;
  if (prev.kind === "punct") return prev.value !== ")" && prev.value !== "]";
  if (prev.kind === "ident") return REGEX_PREFIX_KEYWORDS.has(prev.value);
  return false;
}

/** Single-pass JS/TS tokenizer that ignores comments and non-interpolated template prose. */
export function tokenize(text) {
  const tokens = [];
  const len = text.length;
  let i = 0;
  let line = 1;

  function scanRange(stopAtTemplateExprClose) {
    let braceDepth = 0;
    while (i < len) {
      const ch = text[i];
      if (ch === "\n") {
        line += 1;
        i += 1;
        continue;
      }
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v") {
        i += 1;
        continue;
      }
      // Line comment
      if (ch === "/" && text[i + 1] === "/") {
        i += 2;
        while (i < len && text[i] !== "\n") i += 1;
        continue;
      }
      // Block comment
      if (ch === "/" && text[i + 1] === "*") {
        i += 2;
        while (i < len && !(text[i] === "*" && text[i + 1] === "/")) {
          if (text[i] === "\n") line += 1;
          i += 1;
        }
        i = Math.min(len, i + 2);
        continue;
      }
      // Regex literal
      if (ch === "/" && canStartRegex(tokens[tokens.length - 1] ?? null, text, i)) {
        const start = i;
        i += 1;
        let inClass = false;
        let closed = false;
        while (i < len && text[i] !== "\n") {
          const c = text[i];
          if (c === "\\") {
            i += 2;
            continue;
          }
          if (c === "[") inClass = true;
          else if (c === "]") inClass = false;
          else if (c === "/" && !inClass) {
            i += 1;
            while (i < len && /[a-z]/i.test(text[i])) i += 1;
            closed = true;
            break;
          }
          i += 1;
        }
        if (closed) {
          tokens.push({ kind: "regex", value: "", line });
          continue;
        }
        i = start + 1;
        tokens.push({ kind: "punct", value: "/", line });
        continue;
      }
      // String literal
      if (ch === "'" || ch === '"') {
        const quote = ch;
        const startLine = line;
        i += 1;
        let value = "";
        while (i < len && text[i] !== quote) {
          if (text[i] === "\\") {
            if (i + 1 < len) {
              if (text[i + 1] === "\n") line += 1;
              else value += text[i + 1];
              i += 2;
            } else {
              i += 1;
            }
            continue;
          }
          if (text[i] === "\n") line += 1;
          value += text[i];
          i += 1;
        }
        if (i < len && text[i] === quote) i += 1;
        tokens.push({ kind: "string", value, line: startLine });
        continue;
      }
      // Template literal
      if (ch === "`") {
        const startLine = line;
        i += 1;
        let raw = "";
        let interpolated = false;
        while (i < len && text[i] !== "`") {
          if (text[i] === "\\") {
            if (i + 1 < len) {
              if (text[i + 1] === "\n") line += 1;
              else raw += text[i + 1];
              i += 2;
            } else {
              i += 1;
            }
            continue;
          }
          if (text[i] === "$" && text[i + 1] === "{") {
            interpolated = true;
            i += 2;
            scanRange(true);
            continue;
          }
          if (text[i] === "\n") line += 1;
          raw += text[i];
          i += 1;
        }
        if (i < len && text[i] === "`") i += 1;
        if (!interpolated) tokens.push({ kind: "string", value: raw, line: startLine });
        continue;
      }
      // Template interpolation close
      if (stopAtTemplateExprClose) {
        if (ch === "{") {
          braceDepth += 1;
          tokens.push({ kind: "punct", value: ch, line });
          i += 1;
          continue;
        }
        if (ch === "}") {
          if (braceDepth === 0) {
            i += 1;
            return;
          }
          braceDepth -= 1;
          tokens.push({ kind: "punct", value: ch, line });
          i += 1;
          continue;
        }
      }
      // Identifier
      if (/[A-Za-z_$]/.test(ch)) {
        const start = i;
        i += 1;
        while (i < len && /[A-Za-z0-9_$]/.test(text[i])) i += 1;
        tokens.push({ kind: "ident", value: text.slice(start, i), line });
        continue;
      }
      // Number
      if (/[0-9]/.test(ch)) {
        const start = i;
        i += 1;
        while (i < len && /[0-9A-Za-z_.]/.test(text[i])) i += 1;
        tokens.push({ kind: "number", value: text.slice(start, i), line });
        continue;
      }
      tokens.push({ kind: "punct", value: ch, line });
      i += 1;
    }
  }

  scanRange(false);
  return tokens;
}

function scanCallFirstArg(tokens, openParenIndex, path, kind, violations) {
  let depth = 0;
  for (let j = openParenIndex + 1; j < tokens.length; j += 1) {
    const t = tokens[j];
    if (t.kind === "punct") {
      if (t.value === "(" || t.value === "[" || t.value === "{") depth += 1;
      else if (t.value === ")" || t.value === "]" || t.value === "}") {
        if (depth === 0 && t.value === ")") return j;
        if (depth > 0) depth -= 1;
      } else if (t.value === "," && depth === 0) {
        // Stop inspecting after the first argument (e.g. import(spec, { with: ... })).
        let k = j + 1;
        let inner = 0;
        while (k < tokens.length) {
          const tk = tokens[k];
          if (tk.kind === "punct") {
            if (tk.value === "(") inner += 1;
            else if (tk.value === ")") {
              if (inner === 0) return k;
              inner -= 1;
            }
          }
          k += 1;
        }
        return k;
      }
    } else if (t.kind === "string" && isForbiddenSpecifier(t.value)) {
      violations.push({ path, line: t.line, specifier: t.value, kind });
    }
  }
  return tokens.length - 1;
}

export function scanSource(path, text) {
  const tokens = tokenize(text);
  const violations = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;

    if (tok.kind === "ident" && tok.value === "import" && !(prev?.kind === "punct" && prev.value === ".")) {
      const next = tokens[i + 1];
      if (!next) continue;
      if (next.kind === "punct" && next.value === ".") continue; // import.meta
      if (next.kind === "string") {
        if (isForbiddenSpecifier(next.value)) {
          violations.push({ path, line: next.line, specifier: next.value, kind: "import" });
        }
        i += 1;
        continue;
      }
      if (next.kind === "punct" && next.value === "(") {
        scanCallFirstArg(tokens, i + 1, path, "dynamic import", violations);
        continue;
      }
      // Static import ... from "..."
      let brace = 0;
      for (let j = i + 1; j < tokens.length; j += 1) {
        const cur = tokens[j];
        if (cur.kind === "punct") {
          if (cur.value === "{") brace += 1;
          else if (cur.value === "}") { if (brace > 0) brace -= 1; }
          else if (brace === 0 && (cur.value === ";" || cur.value === "=" || cur.value === "(")) break;
        } else if (brace === 0 && cur.kind === "ident" && cur.value === "from") {
          const spec = tokens[j + 1];
          if (spec?.kind === "string" && isForbiddenSpecifier(spec.value)) {
            violations.push({ path, line: spec.line, specifier: spec.value, kind: "import" });
          }
          i = j + 1;
          break;
        }
      }
      continue;
    }

    if (tok.kind === "ident" && tok.value === "export" && !(prev?.kind === "punct" && prev.value === ".")) {
      let j = i + 1;
      if (tokens[j]?.kind === "ident" && tokens[j].value === "type") j += 1;
      const cur = tokens[j];
      if (!cur || cur.kind !== "punct") continue;
      if (cur.value === "*") {
        j += 1;
        if (tokens[j]?.kind === "ident" && tokens[j].value === "as") j += 2;
      } else if (cur.value === "{") {
        let brace = 1;
        j += 1;
        while (j < tokens.length && brace > 0) {
          if (tokens[j].kind === "punct" && tokens[j].value === "{") brace += 1;
          else if (tokens[j].kind === "punct" && tokens[j].value === "}") brace -= 1;
          j += 1;
        }
      } else {
        continue;
      }
      if (tokens[j]?.kind === "ident" && tokens[j].value === "from") {
        const spec = tokens[j + 1];
        if (spec?.kind === "string" && isForbiddenSpecifier(spec.value)) {
          violations.push({ path, line: spec.line, specifier: spec.value, kind: "export" });
        }
        i = j + 1;
      }
      continue;
    }

    if (
      tok.kind === "ident" &&
      tok.value === "require" &&
      !(prev?.kind === "punct" && prev.value === ".") &&
      !(prev?.kind === "ident" && prev.value === "function")
    ) {
      if (tokens[i + 1]?.kind === "punct" && tokens[i + 1].value === "(") {
        scanCallFirstArg(tokens, i + 1, path, "require", violations);
      } else if (
        tokens[i + 1]?.kind === "punct" &&
        tokens[i + 1].value === "." &&
        tokens[i + 2]?.kind === "ident" &&
        tokens[i + 2].value === "resolve" &&
        tokens[i + 3]?.kind === "punct" &&
        tokens[i + 3].value === "("
      ) {
        scanCallFirstArg(tokens, i + 3, path, "require.resolve", violations);
      }
    }
  }

  return violations;
}

export function checkBoundary(root) {
  const out = execFileSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    maxBuffer: 256 * 1024 * 1024,
  });
  const paths = out.toString("utf8").split("\0").filter((p) => p && isScannedFile(p)).sort();
  const violations = [];
  let scannedCount = 0;
  for (const relPath of paths) {
    const file = resolve(root, relPath);
    if (!existsSync(file)) continue;
    scannedCount += 1;
    const text = readFileSync(file, "utf8");
    violations.push(...scanSource(relPath, text));
  }
  return { scannedCount, violations };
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
  const root = resolve(value("--root") ?? resolve(here, "..", ".."));
  const { scannedCount, violations } = checkBoundary(root);
  if (violations.length > 0) {
    for (const v of violations) {
      console.error(
        `FAIL: ${v.path}:${v.line}: forbidden ${v.kind} of ${JSON.stringify(v.specifier)} (only desktop/src/core/agent/t3-bridge/ may import Effect/t3)`,
      );
    }
    console.error(`check-t3-boundary: ${violations.length} violation${violations.length === 1 ? "" : "s"} in ${scannedCount} files`);
    process.exitCode = 1;
  } else {
    console.log(`check-t3-boundary: ${scannedCount} files scanned, ok`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`check-t3-boundary: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
}
