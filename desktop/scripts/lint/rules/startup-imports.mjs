// Restart must stay under 10 s (invariant 10): the process entry points add no new eager (static, value) import. Today's
// edges are the baseline (one per file and specifier); a new one fails. `import type` / `export type` and `node:` built-ins are not
// counted; dynamic `import()` / `require()` are the lazy form and not counted. Only the entry files are read (a new import in
// a module they already import is not seen here).
import { isTestFile, lineOf, makeResult, stripComments } from "../lib.mjs";

const ENTRY = /^desktop\/src\/(?:server\/botlingd[^/]*|core\/main|main-v3\/main)\.ts$/;
const STATIC = /(?:^|[\n;])[ \t]*(import|export)\s+(type\s+)?(?:[^"';]*?\bfrom\s*)?["']([^"'\n]+)["']/g;

export default {
  id: "startup-imports",
  description: "static value imports of botlingd*, core/main, main-v3/main (per file and specifier, only down)",
  granular: true,
  run(files) {
    const r = makeResult();
    for (const f of files) {
      if (!ENTRY.test(f.path) || isTestFile(f.path)) continue;
      const text = stripComments(f.text);
      STATIC.lastIndex = 0;
      for (let m = STATIC.exec(text); m; m = STATIC.exec(text)) {
        if (m[2] || m[3].startsWith("node:")) continue; // erased, or a Node built-in (no load cost worth a rule)
        if (m[1] === "export" && !/\bfrom\b/.test(m[0])) continue;
        r.add(`${f.path}|${m[3]}`, f.path, lineOf(text, m.index + 1), `eager import of ${m[3]} on the startup path: import it lazily or leave it out (restart < 10 s)`);
      }
    }
    return r.done();
  },
};
