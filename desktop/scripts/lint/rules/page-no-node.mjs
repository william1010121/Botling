// Code that runs in a page (desktop/src/renderer, Web/src) has no Node: no `node:` / fs / path / os / child_process / electron
// import, no `process.<x>`, no `require(`. (The tsconfig split that would enforce this by type is a later step.)
// Counts per file (only down; none today).
import { importsOf, isTestFile, lineOf, makeResult, stripComments } from "../lib.mjs";

const NODE_SPEC = /^(?:node:.*|electron|fs|fs\/promises|path|os|child_process|net|http|https|worker_threads)$/;
const NODE_GLOBAL = /(?<![\w.$])(?:process\.[a-z]+|require\()/g;

export default {
  id: "page-no-node",
  description: "Node imports / process / require in renderer and Web/src sources (only down)",
  granular: true,
  run(files) {
    const r = makeResult();
    for (const f of files) {
      if (!/^(?:desktop\/src\/renderer|Web\/src)\//.test(f.path) || isTestFile(f.path)) continue;
      for (const imp of importsOf(f.text)) if (NODE_SPEC.test(imp.spec)) r.add(f.path, f.path, imp.line, `imports ${imp.spec}: page code runs without Node`);
      const text = stripComments(f.text);
      NODE_GLOBAL.lastIndex = 0;
      for (let m = NODE_GLOBAL.exec(text); m; m = NODE_GLOBAL.exec(text)) r.add(f.path, f.path, lineOf(text, m.index), `${m[0]}: page code runs without Node`);
    }
    return r.done();
  },
};
