import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { makeResult, repoRoot } from "../lib.mjs";

const DOC = "docs/code-standards.md";
const RULES = "desktop/scripts/lint/rules";

export default {
  id: "gate-table",
  description: "each lint rule has exactly one current row in the Mechanical gates table",
  run(_files, { root = repoRoot() } = {}) {
    const r = makeResult();
    const hard = [];
    const fail = (line, message) => hard.push({ file: DOC, line, message });
    const ids = new Set(readdirSync(path.join(root, RULES)).sort()
      .filter((name) => name.endsWith(".mjs")).map((name) => name.slice(0, -4)));
    const lines = readFileSync(path.join(root, DOC), "utf8").split(/\r?\n/);
    const heading = lines.findIndex((line) => /^#{1,6}\s+Mechanical gates\s*$/.test(line));
    const header = heading + 2;
    if (heading < 0 || lines[heading + 1]?.trim() !== "" ||
        !/^\s*\|\s*Rule\s*\|/.test(lines[header] ?? "") ||
        !/^\s*\|[\s:|-]+\|\s*$/.test(lines[header + 1] ?? "")) {
      fail(Math.max(1, heading + 1), "expected the Mechanical gates table below its heading");
      return r.done({ hard, violations: hard });
    }

    const seen = new Set();
    for (let i = header + 2; /^\s*\|/.test(lines[i] ?? ""); i++) {
      const id = /^\s*\|\s*`([a-z][a-z0-9-]*)`\s*\|/.exec(lines[i])?.[1];
      if (!id) fail(i + 1, "expected a lint rule id in the first column");
      else if (!ids.has(id)) fail(i + 1, `stale rule row: ${id}`);
      else if (seen.has(id)) fail(i + 1, `duplicate rule row: ${id}`);
      else seen.add(id);
    }
    for (const id of ids) {
      if (!seen.has(id)) fail(heading + 1, `missing rule row: ${id}`);
    }
    return r.done({ hard, violations: hard });
  },
};
