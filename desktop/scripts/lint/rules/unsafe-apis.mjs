// Counts (only down) of calls the checklist and the UI rules warn about, per area:
//   realpath-js  `realpathSync(` / `fs.realpathSync(` without `.native` (checklist item 1: the JS one keeps the case you typed)
//   inner-html   `.innerHTML =` / `.outerHTML =` / `insertAdjacentHTML(` (build nodes, or sanitize at one place)
//   dynamic-code `eval(` / `new Function(`
// Text scan on comment-stripped source; a match inside a string (an HTML template) counts too. Tests are not scanned.
import { isTestFile, lineOf, makeResult, stripComments } from "../lib.mjs";

const CHECKS = [
  { id: "realpath-js", re: /\brealpathSync\(/g, message: "realpathSync( keeps the case you typed: use realpathSync.native (checklist 1)" },
  { id: "inner-html", re: /\.(?:innerHTML|outerHTML)\s*(?:\+)?=(?!=)|\binsertAdjacentHTML\(/g, message: "HTML string into the DOM: build nodes or go through the one sanitizer" },
  { id: "dynamic-code", re: /(?<![\w.$])eval\(|\bnew Function\(/g, message: "dynamic code evaluation" },
];
const AREAS = [["desktop/src", "desktop/src/"], ["builtin-plugins", "desktop/builtin-plugins/"], ["Web", "Web/"]];

export default {
  id: "unsafe-apis",
  description: "realpathSync without .native, innerHTML assignment, eval / new Function per area (only down)",
  run(files) {
    const r = makeResult();
    for (const f of files) {
      const area = AREAS.find(([, prefix]) => f.path.startsWith(prefix));
      if (!area || isTestFile(f.path) || !/realpathSync|innerHTML|outerHTML|insertAdjacentHTML|eval\(|new Function\(/.test(f.text)) continue;
      const text = stripComments(f.text);
      for (const c of CHECKS) {
        c.re.lastIndex = 0;
        for (let m = c.re.exec(text); m; m = c.re.exec(text)) r.add(`${area[0]}|${c.id}`, f.path, lineOf(text, m.index), c.message);
      }
    }
    return r.done();
  },
};
