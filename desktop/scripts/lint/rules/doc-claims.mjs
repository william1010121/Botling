// Every written rule names its check (prevention practice 1). In the contract docs (DOCS):
//  1. a list item or table row inside a `<!-- rules -->` ... `<!-- /rules -->` region must carry a tag:
//     `[check: <lint rule id | rule-id/key | test file>, ...]`, `[review]` (only a reviewer can check it) or `[aspiration]`;
//  2. a `[check: x]` anywhere in those docs must name a rule in `rules/` (with `/key`, a key that rule's file mentions) or a
//     tracked test file; an id in PENDING is accepted as a pending finding (its card is not merged yet; delete the entry then);
//  3. a backticked repo path (a file name with an extension, or a folder ending in `/`) must be a tracked path or end of one.
//     Lines saying a thing was `removed` / `no longer exist` are skipped; so are `out/`, `node_modules/`, `dist/` (build output),
//     `.bot/...` (per-project runtime files) and PENDING_PATHS (a file a card in flight adds: pending, not failing).
// A region marker is a comment on a line of its own. Fenced code and inline code are never read for tags. Run the file itself for the number "rules with a check / all rules":
//   node scripts/lint/rules/doc-claims.mjs
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeResult, repoRoot } from "../lib.mjs";

export const DOCS = ["docs/engine-contract.md", "docs/plugin-tiers.md", "docs/code-standards.md"];
/** Check ids that a card in flight will add: `{ id: "<card>" }`. Delete an entry when its rule is merged. */
export const PENDING = { migrations: "PV3", "hub-members": "L3" };

/** Paths a card in flight will add: `{ path: "<card>" }`. Delete an entry when the file is merged. */
export const PENDING_PATHS = { "docs/migrations.md": "PV3" };

const TAG = /\[check:([^\]\n]*)\]/g;
const SIMPLE_TAG = /\[(review|aspiration)\]/g;
const GENERATED_DIRS = ["out/", "node_modules/", "dist/"];
const GONE = /\b(removed|no longer exist)/i;
const PATH_EXT = /\.(?:tsx?|mts|[cm]?js|json|md|html|css|ya?ml|sh|txt)(?::\d+(?:-\d+)?)?(?:#[\w-]+)?$/;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

const stripCode = (line) => line.replace(/`[^`\n]*`/g, (m) => " ".repeat(m.length));
const isFence = (line) => /^\s*(```|~~~)/.test(line);

/** Lines with fence state: `[{ line (1-based), text, fenced }]`. A fence marker line counts as fenced. */
function lineInfo(text) {
  let fenced = false;
  return text.replace(/\r\n?/g, "\n").split("\n").map((t, i) => {
    const marker = isFence(t);
    if (marker) fenced = !fenced;
    return { line: i + 1, text: t, fenced: fenced || marker };
  });
}

/** Items inside rules regions plus region marker problems. An item: a list item at indent 0 (with its continuation) or a table data row. */
export function regionItems(text) {
  const items = [];
  const problems = [];
  let openAt = 0;
  let current = null;
  let afterBlank = false;
  const lines = lineInfo(text);
  for (let i = 0; i < lines.length; i++) {
    const { line, text: t, fenced } = lines[i];
    if (!fenced && /^\s*<!--\s*rules\s*-->\s*$/.test(t)) {
      if (openAt) problems.push({ line, message: `<!-- rules --> opened again; the region from line ${openAt} is still open` });
      openAt = line;
      current = null;
      continue;
    }
    if (!fenced && /^\s*<!--\s*\/rules\s*-->\s*$/.test(t)) {
      if (!openAt) problems.push({ line, message: "<!-- /rules --> without an opening <!-- rules -->" });
      openAt = 0;
      current = null;
      continue;
    }
    if (!openAt) continue;
    if (fenced) {
      if (current) current.lines.push(t);
      continue;
    }
    const blank = !t.trim();
    const listStart = /^(?:[-*+]|\d+[.)])\s+/.test(t);
    const row = /^\s*\|.*\|\s*$/.test(t);
    const separator = row && /^\s*\|[\s:|-]+\|\s*$/.test(t);
    const nextIsSeparator = row && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1].text);
    if (/^\s*#{1,6}\s/.test(t) || (!blank && !listStart && !row && !/^\s/.test(t) && afterBlank)) current = null;
    if (listStart) {
      current = { line, lines: [t] };
      items.push(current);
    } else if (row) {
      current = null;
      if (!separator && !nextIsSeparator) items.push({ line, lines: [t] });
    } else if (current && !blank) {
      current.lines.push(t);
    }
    afterBlank = blank;
  }
  if (openAt) problems.push({ line: openAt, message: "<!-- rules --> is never closed with <!-- /rules -->" });
  return { items, problems };
}

/** Tags in a text (code spans and fenced code ignored): `[{ line, kind, refs }]`. */
export function tagsOf(text) {
  const tags = [];
  for (const { line, text: t, fenced } of lineInfo(text)) {
    if (fenced) continue;
    const s = stripCode(t);
    for (const m of s.matchAll(TAG)) tags.push({ line, kind: "check", refs: m[1].split(",").map((x) => x.trim()).filter(Boolean) });
    for (const m of s.matchAll(SIMPLE_TAG)) tags.push({ line, kind: m[1], refs: [] });
  }
  return tags;
}

/** The kind of an item (`check` wins over `review` over `aspiration`), or null when untagged. */
function itemKind(item) {
  const kinds = tagsOf(item.lines.join("\n")).map((t) => t.kind);
  return ["check", "review", "aspiration"].find((k) => kinds.includes(k)) ?? null;
}

/** Backticked repo paths: `[{ line, path }]`. */
export function pathsOf(text) {
  const found = [];
  for (const { line, text: t, fenced } of lineInfo(text)) {
    if (fenced || GONE.test(t)) continue;
    for (const m of t.matchAll(/`([^`\n]+)`/g)) {
      const raw = m[1];
      if (/[\s<>*{}()$=|,;~]/.test(raw) || /^(?:\/|https?:|\.\.?\/|\.bot\/)/.test(raw) || /^\.\w+$/.test(raw)) continue;
      const isDir = raw.endsWith("/") && raw.length > 1;
      if (!isDir && !PATH_EXT.test(raw)) continue;
      found.push({ line, path: raw.replace(/#[\w-]+$/, "").replace(/:\d+(?:-\d+)?$/, "") });
    }
  }
  return found;
}

const hasPath = (tracked, p) => (p.endsWith("/")
  ? GENERATED_DIRS.includes(p) || tracked.some((t) => t.startsWith(p) || t.includes(`/${p}`))
  : tracked.some((t) => t === p || t.endsWith(`/${p}`)));

/** Resolve one `[check: ref]`: `{ ok }` or `{ pending: card }` or `{ error }`. env: `{ ruleIds, ruleText(id), tracked }`. */
function resolveRef(ref, env) {
  if (env.ruleIds.has(ref)) return { ok: true };
  const m = /^([a-z][a-z0-9-]*)[/:](.+)$/.exec(ref);
  if (m && env.ruleIds.has(m[1]) && !TEST_FILE.test(ref)) {
    return env.ruleText(m[1]).includes(m[2]) ? { ok: true } : { error: `rule ${m[1]} has no check named ${m[2]}` };
  }
  if (TEST_FILE.test(ref)) return hasPath(env.tracked, ref) ? { ok: true } : { error: `test file ${ref} is not on disk` };
  if (Object.hasOwn(PENDING, ref)) return { pending: PENDING[ref] };
  return { error: `no lint rule or test file named ${ref}` };
}

/** Findings of one doc: `[{ key, line, message, pending? }]`. */
export function checkDoc(docPath, text, env) {
  const out = [];
  const { items, problems } = regionItems(text);
  for (const p of problems) out.push({ key: `region|${docPath}`, line: p.line, message: p.message });
  for (const item of items) {
    if (!itemKind(item)) out.push({ key: `untagged|${docPath}`, line: item.line, message: `rule has no tag: add [check: <rule id or test file>], [review] or [aspiration]: ${item.lines[0].trim().slice(0, 70)}` });
  }
  for (const tag of tagsOf(text)) {
    if (tag.kind === "check" && !tag.refs.length) out.push({ key: `bad-check|${docPath}`, line: tag.line, message: "[check:] names nothing" });
    for (const ref of tag.kind === "check" ? tag.refs : []) {
      const res = resolveRef(ref, env);
      if (res.error) out.push({ key: `bad-check|${docPath}`, line: tag.line, message: `[check: ${ref}]: ${res.error}` });
      else if (res.pending) out.push({ key: `bad-check|${docPath}`, line: tag.line, message: `[check: ${ref}] is not merged yet`, pending: res.pending });
    }
  }
  for (const p of pathsOf(text)) {
    if (hasPath(env.tracked, p.path)) continue;
    if (Object.hasOwn(PENDING_PATHS, p.path)) out.push({ key: `missing-path|${docPath}`, line: p.line, message: `\`${p.path}\` does not exist yet`, pending: PENDING_PATHS[p.path] });
    else out.push({ key: `missing-path|${docPath}`, line: p.line, message: `\`${p.path}\` is not a path in this repo: fix the doc (or say it was removed on that line)` });
  }
  return out;
}

/** `{ all, check, pendingCheck, review, aspiration, untagged }` over the items of a doc's rules regions. */
export function summarize(text, env) {
  const s = { all: 0, check: 0, pendingCheck: 0, review: 0, aspiration: 0, untagged: 0 };
  for (const item of regionItems(text).items) {
    s.all++;
    const kind = itemKind(item);
    if (!kind) s.untagged++;
    else if (kind !== "check") s[kind]++;
    else {
      const refs = tagsOf(item.lines.join("\n")).filter((t) => t.kind === "check").flatMap((t) => t.refs);
      const results = refs.map((r) => resolveRef(r, env));
      if (results.some((r) => r.ok)) s.check++;
      else if (results.some((r) => r.pending)) s.pendingCheck++;
      else s.untagged++;
    }
  }
  return s;
}

function loadEnv(root) {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)));
  const ruleFiles = readdirSync(dir).filter((n) => n.endsWith(".mjs"));
  const texts = new Map();
  for (const n of ruleFiles) {
    const t = readFileSync(path.join(dir, n), "utf8");
    texts.set(/^ {2}id:\s*"([^"]+)",/m.exec(t)?.[1] ?? n.replace(/\.mjs$/, ""), t);
  }
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, maxBuffer: 64 * 1024 * 1024 }).toString("utf8").split("\0").filter(Boolean);
  return { ruleIds: new Set(texts.keys()), ruleText: (id) => texts.get(id) ?? "", tracked };
}

export default {
  id: "doc-claims",
  description: "every rule in a contract doc's rules region has a [check] / [review] / [aspiration] tag; tags and backticked paths point at things that exist",
  granular: true,
  run() {
    const r = makeResult();
    const root = repoRoot();
    const env = loadEnv(root);
    for (const doc of DOCS) {
      let text;
      try {
        text = readFileSync(path.join(root, doc), "utf8");
      } catch {
        r.add(`missing-doc|${doc}`, doc, 1, `${doc} is not readable: update DOCS in rules/doc-claims.mjs to where the doc lives`);
        continue;
      }
      for (const f of checkDoc(doc, text, env)) {
        if (f.pending) r.addPending(f.pending, f.key, doc, f.line, f.message);
        else r.add(f.key, doc, f.line, f.message);
      }
    }
    return r.done();
  },
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = repoRoot();
  const env = loadEnv(root);
  const total = { all: 0, check: 0, pendingCheck: 0, review: 0, aspiration: 0, untagged: 0 };
  for (const doc of DOCS) {
    const s = summarize(readFileSync(path.join(root, doc), "utf8"), env);
    console.log(`${doc}: ${s.check + s.pendingCheck} / ${s.all} with a check (pending ${s.pendingCheck}), review ${s.review}, aspiration ${s.aspiration}, untagged ${s.untagged}`);
    for (const k of Object.keys(total)) total[k] += s[k];
  }
  console.log(`rules with a mechanical check / all rules: ${total.check + total.pendingCheck} / ${total.all} (merged checks ${total.check}, pending ${total.pendingCheck})`);
}
