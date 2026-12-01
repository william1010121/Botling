// Web cron field parsing (comma list, then `range/step`) lives in Web/src/cron-fields.ts (W1). Another Web/src file that splits a
// field on "," and then on "/" is a second parser. Today's copies (until W1 is merged) are the baseline; the core has its own
// (desktop/src/core/routines.ts: Web may not import it), so only Web/src is checked.
import { lineOf, makeResult, stripComments } from "../lib.mjs";

const SPLIT = /\.split\(\s*","\s*\)[\s\S]{0,200}?\.split\(\s*"\/"\s*\)/g;

export default {
  id: "cron-single-parser",
  description: "cron field splitting (',' then '/') in Web/src outside cron-fields.ts",
  granular: true,
  run(files) {
    const r = makeResult();
    for (const f of files) {
      if (!f.path.startsWith("Web/src/") || f.path === "Web/src/cron-fields.ts" || /\.test\./.test(f.path) || !f.text.includes('.split("/")')) continue;
      const text = stripComments(f.text);
      SPLIT.lastIndex = 0;
      for (let m = SPLIT.exec(text); m; m = SPLIT.exec(text)) r.add(f.path, f.path, lineOf(text, m.index), "splits a cron field on ',' then '/': use parseCronFields from cron-fields.ts");
    }
    return r.done();
  },
};
