// Deterministic canonical JSON/schema freezing, ASCII ordering, real path resolution (L-001),
// control-char sanitization (L-004), and secret redaction (L-015) for UnifiedMcpAggregator.
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/** Prototype-chain keys rejected for data-supplied identifiers (CS-01 / L-003). */
export const PROTO_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
]);

const SECRET_FLAG_RE = /^--?.*(?:key|token|secret|pass|password|auth|bearer|credential|cookie|header)$/i;
const SECRET_EQ_RE = /^--?[^=\s]*(?:key|token|secret|pass|password|auth|bearer|credential|cookie|header)[^=\s]*=(.+)$/i;
const SECRET_VALUE_RE = /\b(?:sk-|ghp_|gho_|github_pat_|xoxb-|xoxp-|AIza)[A-Za-z0-9._-]+/g;
const AUTH_SCHEME_RE = /\b(?:Bearer|Basic)\s+\S+/gi;
const URL_USERINFO_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@]+)@/g;
const URL_QUERY_RE = /(https?:\/\/[^\s?#]+)\?[^\s#]+(?:#[^\s]*)?/gi;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Locale-independent ASCII code-unit ordering for deterministic KV prompt-cache layout. */
export function asciiCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Deterministic sorted-key JSON serialization (omits undefined object keys, maps undefined array elements to null). */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((key) => Object.hasOwn(obj, key) && obj[key] !== undefined)
    .sort(asciiCompare);
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`).join(",")}}`;
}

/** Recursively freezes an object/array graph in place. */
export function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (Object.hasOwn(obj, key)) deepFreeze(obj[key]);
  }
  return Object.freeze(value);
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeValue(item)));
  }
  const src = value as Record<string, unknown>;
  const keys = Object.keys(src)
    .filter((key) => Object.hasOwn(src, key) && src[key] !== undefined)
    .sort(asciiCompare);
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    Object.defineProperty(out, key, {
      value: canonicalizeValue(src[key]),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

/** Returns a deep-cloned, deep-key-sorted, deeply frozen JSON schema object. */
export function canonicalizeSchema(input: Record<string, unknown>): Readonly<Record<string, unknown>> {
  const cloned = canonicalizeValue(input) as Record<string, unknown>;
  return deepFreeze(cloned);
}

/** Single-line control-character-free text suitable for errors and logs (L-004). */
export function cleanSingleLine(text: string, maxLen = 500): string {
  const cleaned = text
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}...` : cleaned;
}

/** Collects sensitive string values from a server config so they can be scrubbed from errors/logs (L-015). */
export function collectSecretValues(rawConfig: Record<string, unknown>): readonly string[] {
  const found = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (trimmed.length >= 3) found.add(trimmed);
    const authMatch = /^(?:Bearer|Basic)\s+(\S+)$/i.exec(trimmed);
    if (authMatch && authMatch[1] && authMatch[1].length >= 3) found.add(authMatch[1]);
  };

  if (isPlainObject(rawConfig.env)) {
    for (const [, val] of Object.entries(rawConfig.env)) add(val);
  }
  if (isPlainObject(rawConfig.headers)) {
    for (const [, val] of Object.entries(rawConfig.headers)) add(val);
  }
  if (typeof rawConfig.url === "string" && rawConfig.url.trim()) {
    try {
      const parsed = new URL(rawConfig.url.trim());
      if (parsed.password) {
        add(parsed.password);
        try {
          add(decodeURIComponent(parsed.password));
        } catch {
          // Malformed percent-encoding already covered by raw form.
        }
      }
      for (const [, val] of parsed.searchParams.entries()) add(val);
    } catch {
      // Unparseable URL handled by validator.
    }
  }
  if (Array.isArray(rawConfig.args)) {
    let takeNext = false;
    for (const item of rawConfig.args) {
      if (typeof item !== "string") continue;
      if (takeNext) {
        add(item);
        takeNext = false;
        continue;
      }
      const eq = SECRET_EQ_RE.exec(item);
      if (eq?.[1]) {
        add(eq[1]);
        continue;
      }
      if (item === "-H" || SECRET_FLAG_RE.test(item)) {
        takeNext = true;
        continue;
      }
      if (/^(?:sk-|ghp_|gho_|github_pat_|xoxb-|xoxp-|AIza|Bearer\s|Basic\s)/i.test(item)) {
        add(item);
      }
    }
  }
  return [...found].sort((a, b) => b.length - a.length || asciiCompare(a, b));
}

/** Scrubs known secret values, common credential patterns, URL credentials/queries, and control chars (L-004, L-015). */
export function redactSecrets(text: string, secretValues: readonly string[] = []): string {
  let out = text;
  for (const secret of secretValues) {
    if (secret.length >= 3 && out.includes(secret)) {
      out = out.split(secret).join("<redacted>");
    }
  }
  out = out.replace(URL_USERINFO_RE, "$1<redacted>@");
  out = out.replace(URL_QUERY_RE, "$1");
  out = out.replace(AUTH_SCHEME_RE, "<redacted>");
  out = out.replace(SECRET_VALUE_RE, "<redacted>");
  return cleanSingleLine(out);
}

/** Resolves a working directory via native realpath (walking up to nearest existing ancestor) and folds macOS firmlink (L-001). */
export function resolveRealCwd(cwd: string): string {
  const abs = resolve(cwd);
  let head = abs;
  const tail: string[] = [];
  let resolved = abs;
  for (let depth = 0; depth < 256; depth += 1) {
    try {
      resolved = join(realpathSync.native(head), ...tail);
      break;
    } catch {
      const parent = dirname(head);
      if (parent === head) {
        resolved = abs;
        break;
      }
      tail.unshift(basename(head));
      head = parent;
    }
  }
  if (process.platform === "darwin" && resolved.startsWith("/System/Volumes/Data/")) {
    return resolved.slice("/System/Volumes/Data".length);
  }
  return resolved;
}
