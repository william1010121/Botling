// Cron field splitting (comma list, then range/step) lives in desktop/src/contract/cron.ts.
import { lineOf, makeResult, stripComments } from "../lib.mjs";

const SPLIT = /\.split\(\s*","\s*\)[\s\S]{0,200}?\.split\(\s*"\/"\s*\)/g;

export default {
  id: "cron-single-parser",
  description: "cron field splitting (',' then '/') outside desktop/src/contract/cron.ts",
  granular: true,
  run(files) {
    const r = makeResult();
    for (const f of files) {
      if (!/^(Web|desktop)\/src\//.test(f.path) || f.path === "desktop/src/contract/cron.ts" || /\.test\./.test(f.path) || !f.text.includes('.split("/")')) continue;
      const text = stripComments(f.text);
      SPLIT.lastIndex = 0;
      for (let m = SPLIT.exec(text); m; m = SPLIT.exec(text)) r.add(f.path, f.path, lineOf(text, m.index), "splits a cron field on ',' then '/': use parseCronFields from desktop/src/contract/cron.ts");
    }
    return r.done();
  },
};
