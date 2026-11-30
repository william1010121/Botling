// node:sqlite has one intended entry (server/store/sqlite.ts). Today's other importers are allowlisted; a new one fails.
import { importsOf, isTestFile, makeResult } from "../lib.mjs";

export default {
  id: "sqlite-single-entry",
  description: "node:sqlite imported only by files already doing so (non-test sources)",
  granular: true,
  run(files) {
    const r = makeResult();
    for (const f of files) {
      if (isTestFile(f.path) || !f.text.includes("sqlite")) continue;
      for (const imp of importsOf(f.text)) {
        if (imp.spec === "node:sqlite" || imp.spec === "sqlite") {
          r.add(f.path, f.path, imp.line, "imports node:sqlite; go through desktop/src/server/store/sqlite.ts");
        }
      }
    }
    return r.done();
  },
};
