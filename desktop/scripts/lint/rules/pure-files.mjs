// Files that web bundles pull in must stay free of Node: each listed file may import only from the listed prefixes, and
// never a `node:` module. Add a file here when its header says "browser-safe".
import { fileAt, importsOf, makeResult } from "../lib.mjs";

const PURE = [
  { path: "desktop/src/core/note-pdf-quote.ts", prefixes: ["../protocol/"], why: "browser-safe PDF quote parser (web-v3 bundles must not pull in node:crypto)" },
];

export default {
  id: "pure-files",
  description: "browser-safe files import only from their allowed prefixes and no node: module",
  granular: true,
  run(files) {
    const r = makeResult();
    for (const rule of PURE) {
      const f = fileAt(files, rule.path);
      if (!f) {
        r.add(rule.path, rule.path, 1, `${rule.path} is gone; update rules/pure-files.mjs`);
        continue;
      }
      for (const imp of importsOf(f.text)) {
        if (imp.spec.startsWith("node:") || !rule.prefixes.some((p) => imp.spec.startsWith(p))) {
          r.add(rule.path, f.path, imp.line, `imports ${imp.spec}: ${rule.why}; allowed: ${rule.prefixes.join(", ")}`);
        }
      }
    }
    return r.done();
  },
};
