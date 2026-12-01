import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isTestFile, lineOf, makeResult, repoRoot } from "../lib.mjs";
import { syntaxOf, syntaxLine, visitSyntax } from "./hub-members.mjs";

const SOURCE = /^(?:desktop\/(?:src|builtin-plugins)|Web\/(?:src|host|kit))\//;
const TOKEN_FILES = new Set(["Web/src/tokens.css"]);
const HEX = /#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{4}|[\da-f]{3})(?![\w-])/gi;
const CSS_TOKENS = /\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\burl\((?:\\[\s\S]|[^\\)])*\)|#[\w-]+|[{};]/gi;
const DECLARATION = /^\s*(?:\/\*[\s\S]*?\*\/\s*)*[-\w]+\s*:/;

function inScope(path) {
  return SOURCE.test(path) && !TOKEN_FILES.has(path) && !isTestFile(path);
}

// loadFiles() only supplies JS/TS. Keep the CSS scan on the same git-index boundary.
function trackedStylesheets(root = repoRoot()) {
  const paths = execFileSync("git", ["ls-files", "-z", "--", "desktop", "Web"], { cwd: root }).toString("utf8").split("\0");
  const files = [];
  for (const path of paths) {
    if (!path.endsWith(".css") || !inScope(path)) continue;
    try {
      files.push({ path, text: readFileSync(join(root, path), "utf8") });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      // The index can still list a file deleted in this working tree.
    }
  }
  return files;
}

function scanCss(text, add) {
  let start = 0;
  let hashes = [];
  for (const { 0: token, index } of text.matchAll(CSS_TOKENS)) {
    if (token.startsWith("#")) {
      hashes.push({ token, index });
      continue;
    }
    if (token !== ";" && token !== "}" && token !== "{") continue;
    // A rule's selector ends at "{". Its ID selectors cannot count as color values.
    if (token !== "{" && hashes.length && DECLARATION.test(text.slice(start, hashes[0].index))) {
      for (const hash of hashes) {
        if ([...hash.token.matchAll(HEX)].length) add(lineOf(text, hash.index), hash.token);
      }
    }
    hashes = [];
    start = index + 1;
  }
}

export default {
  id: "hex-colors",
  description: "Hex colors in CSS declarations and TSX string values outside the token stylesheet",
  run(files, { stylesheets = trackedStylesheets() } = {}) {
    const result = makeResult();
    for (const file of [...files, ...stylesheets]) {
      if (!inScope(file.path) || !file.text.includes("#")) continue;
      const add = (line, color) => result.add("colors", file.path, line, "use a color token for " + color);
      if (file.path.endsWith(".css")) scanCss(file.text, add);
      if (!file.path.endsWith(".tsx")) continue;
      const { ts, source } = syntaxOf(file);
      visitSyntax(ts, source, (node) => {
        if (!ts.isStringLiteralLike(node) && !ts.isTemplateLiteralToken(node)) return;
        const text = node.text.replace(/\burl\([^)]*\)/gi, "");
        for (const color of text.matchAll(HEX)) add(syntaxLine(source, node), color[0]);
      });
    }
    return result.done();
  },
};
