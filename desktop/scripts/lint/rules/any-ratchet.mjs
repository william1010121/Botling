// Type escapes and checker suppressions per top-level area (only down). This is a text scan.
import { lineOf, makeResult } from "../lib.mjs";

const PATTERNS = [
  { kind: "as-any", re: /\bas any\b/g },
  { kind: "as-unknown-as", re: /\bas unknown as\b/g },
  { kind: "colon-any", re: /:\s*any\b/g },
  { kind: "angle-any", re: /<any>/g },
  { kind: "ts-expect-error", re: /@ts-expect-error\b/g },
  { kind: "ts-ignore", re: /@ts-ignore\b/g },
];

export function areaOf(p) {
  if (p.startsWith("desktop/src/")) return "desktop/src";
  if (p.startsWith("desktop/test/")) return "desktop/test";
  if (p.startsWith("desktop/builtin-plugins/")) return "builtin-plugins";
  if (p.startsWith("Web/")) return "Web";
  return null;
}

export default {
  id: "any-ratchet",
  description: "as any / as unknown as / : any / <any> and @ts-expect-error / @ts-ignore per area (only down)",
  run(files) {
    const r = makeResult();
    for (const f of files) {
      const area = areaOf(f.path);
      if (!area || !/any|@ts-/.test(f.text)) continue;
      for (const { kind, re } of PATTERNS) {
        re.lastIndex = 0;
        for (let m = re.exec(f.text); m; m = re.exec(f.text)) r.add(`${area}|${kind}`, f.path, lineOf(f.text, m.index), `\`${m[0].trim()}\``);
      }
    }
    return r.done();
  },
};
