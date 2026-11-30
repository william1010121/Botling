// CS-01 advice (never fails): `obj[key]` where `key` is a parameter named id|key|name|hash, in a function that does not
// call Object.hasOwn / hasOwnProperty / .has( . Printed with --advice. Text scan first, TypeScript AST only for matches.
import { createRequire } from "node:module";
import { isTestFile, makeResult } from "../lib.mjs";

const require = createRequire(import.meta.url);
const CANDIDATE = /\[(?:id|key|name|hash)\]/;
const GUARD = /Object\.hasOwn\(|hasOwnProperty|\.has\(|\bin\s+\w+|new Map\b/;

export default {
  id: "hasown-hint",
  description: "CS-01 advice: bracket lookup by id/key/name/hash parameter without a hasOwn guard (warning only)",
  advice: true,
  run(files) {
    const r = makeResult();
    const advice = [];
    const seen = new Set();
    let ts = null;
    for (const f of files) {
      if (isTestFile(f.path) || !f.path.startsWith("desktop/src/") && !f.path.startsWith("Web/src/") && !f.path.startsWith("desktop/builtin-plugins/")) continue;
      if (!CANDIDATE.test(f.text)) continue;
      ts ??= require("typescript");
      const kind = f.path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
      const sf = ts.createSourceFile(f.path, f.text, ts.ScriptTarget.Latest, true, kind);
      const visit = (node) => {
        if (ts.isFunctionLike(node) && node.body && node.parameters) {
          const names = new Set(node.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : "")).filter((n) => /^(?:id|key|name|hash)$/.test(n)));
          if (names.size > 0 && !GUARD.test(node.body.getText(sf))) {
            const walk = (n) => {
              if (ts.isFunctionLike(n) && n !== node) return;
              if (ts.isElementAccessExpression(n) && ts.isIdentifier(n.argumentExpression) && names.has(n.argumentExpression.text)) {
                const { line } = sf.getLineAndCharacterOfPosition(n.getStart(sf));
                const message = `CS-01: \`${n.getText(sf)}\` looks up a data key; use Object.hasOwn or a Map`;
                if (!seen.has(`${f.path}:${line}:${message}`)) {
                  seen.add(`${f.path}:${line}:${message}`);
                  advice.push({ file: f.path, line: line + 1, message });
                }
              }
              ts.forEachChild(n, walk);
            };
            walk(node.body);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
    return r.done({ advice });
  },
};
