// docs/engine-contract.md: engine differences belong in the capabilities table, not in `engine === "x"` branches.
// Counts per directory of core (core/agent is the engine layer and is not counted); they may only go down.
import { isTestFile, lineOf, makeResult } from "../lib.mjs";

const NAMES = "(?:claude|codex|agy)";
const PATTERNS = [
  { kind: "compare", re: new RegExp(`(?:===|!==|==|!=)\\s*["']${NAMES}["']|["']${NAMES}["']\\s*(?:===|!==|==|!=)`, "g") },
  { kind: "case", re: new RegExp(`\\bcase\\s+["']${NAMES}["']\\s*:`, "g") },
  { kind: "instanceof", re: /\binstanceof\s+(?:ClaudeHead|CodexHead|AgyAcpHead)\b/g },
];

export function bucketOf(p) {
  if (!p.startsWith("desktop/src/core/") || isTestFile(p)) return null;
  if (p.startsWith("desktop/src/core/agent/")) return null;
  if (p.startsWith("desktop/src/core/bot/")) return "core/bot";
  if (p.startsWith("desktop/src/core/server/")) return "core/server";
  return "core/other";
}

export default {
  id: "engine-name-ratchet",
  description: "engine-name comparisons and instanceof <X>Head per core directory (only down)",
  run(files) {
    const r = makeResult();
    for (const f of files) {
      const bucket = bucketOf(f.path);
      if (!bucket || !/claude|codex|agy|Head/.test(f.text)) continue;
      for (const { kind, re } of PATTERNS) {
        re.lastIndex = 0;
        for (let m = re.exec(f.text); m; m = re.exec(f.text)) {
          r.add(`${bucket}|${kind}`, f.path, lineOf(f.text, m.index), `engine name check (${kind}); use the capabilities table`);
        }
      }
    }
    return r.done();
  },
};
