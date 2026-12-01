// desktop/test/unit hygiene (only down): fixed setTimeout waits without a `// CS-08:` note (CS-08), source-text reads of
// src/ (CS-04), and `.only(` which is always an error.
import { lineOf, makeResult } from "../lib.mjs";

const FIXED_WAIT = /new Promise(?:<[^>]*>)?\(\s*\(?\s*\w+\s*\)?\s*=>\s*(?:\{\s*)?setTimeout\(/g;
const READ_SRC = /readFileSync\([^)]*\bsrc\//g;
const ONLY = /\b(?:describe|it|test)\.only\(|\.only\(/g;

export default {
  id: "test-hygiene",
  description: "fixed delays without CS-08 note, readFileSync of src/, .only( in test/unit",
  run(files) {
    const r = makeResult();
    const hard = [];
    for (const f of files) {
      if (!f.path.startsWith("desktop/test/unit/")) continue;
      const lines = f.text.split("\n");
      FIXED_WAIT.lastIndex = 0;
      for (let m = FIXED_WAIT.exec(f.text); m; m = FIXED_WAIT.exec(f.text)) {
        const line = lineOf(f.text, m.index);
        const noted = /CS-08:/.test(lines[line - 1] ?? "") || /CS-08:/.test(lines[line - 2] ?? "");
        if (!noted) r.add("fixed-wait", f.path, line, "fixed setTimeout wait: wait for the event or add `// CS-08: fixed delay kept — <reason>`");
      }
      READ_SRC.lastIndex = 0;
      for (let m = READ_SRC.exec(f.text); m; m = READ_SRC.exec(f.text)) {
        r.add("read-src-text", f.path, lineOf(f.text, m.index), "reads a src/ file as text; assert behavior instead (CS-04)");
      }
      if (f.text.includes(".only(")) {
        ONLY.lastIndex = 0;
        for (let m = ONLY.exec(f.text); m; m = ONLY.exec(f.text)) hard.push({ key: "only", file: f.path, line: lineOf(f.text, m.index), message: "`.only(` left in a test" });
      }
    }
    return r.done({ hard });
  },
};
