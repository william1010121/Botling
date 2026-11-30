// A collaborator under core/bot/ writes a Bot field through a named transition, never through a `set X(v)` bridge accessor
// (`set X(v) { this.host.X = v; }`, M7-S59; was the source-text test bot-foreign-writes "no set accessor in a bridge block").
// Checked on the whole file (a superset of the bridge blocks: every bridge sits in a file of this folder). Always failing.
import { lineOf, makeResult, stripComments } from "../lib.mjs";

const SETTER = /^[ \t]*(?:(?:private|public|protected)\s+)?(?:static\s+)?set\s+(\w+)\s*\(/gm;

export default {
  id: "bot-set-accessor",
  description: "no `set X(` accessor in desktop/src/core/bot/*.ts",
  granular: true,
  run(files) {
    const r = makeResult();
    const bots = files.filter((f) => /^desktop\/src\/core\/bot\/[^/]+\.ts$/.test(f.path) && !/\.test\./.test(f.path));
    if (bots.length === 0) r.add("anchor", "desktop/src/core/bot/", 1, "no files under desktop/src/core/bot/; update this rule to where the bot collaborators live");
    for (const f of bots) {
      const text = stripComments(f.text);
      SETTER.lastIndex = 0;
      for (let m = SETTER.exec(text); m; m = SETTER.exec(text)) {
        r.add(f.path, f.path, lineOf(text, m.index), `\`set ${m[1]}(\` accessor: write the field through a named transition on its owner, not a bridge setter`);
      }
    }
    return r.done();
  },
};
