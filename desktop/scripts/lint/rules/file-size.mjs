// Two size ratchets: files over 800 lines (.ts/.tsx under src / Web/src) may not grow, and lines over 200 characters
// are counted per file (a file may not get more long lines; a file with none stays at none).
import { isTestFile, makeResult } from "../lib.mjs";

export const MAX_LINES = 800;
export const MAX_LINE_LENGTH = 200;

const inSrc = (p) => /^(desktop\/src\/|Web\/src\/|desktop\/builtin-plugins\/[^/]+\/src\/)/.test(p) && !isTestFile(p);

export default {
  id: "file-size",
  description: `files over ${MAX_LINES} lines and lines over ${MAX_LINE_LENGTH} characters (may not grow)`,
  granular: true,
  run(files) {
    const r = makeResult();
    for (const f of files) {
      if (!inSrc(f.path) || !/\.tsx?$/.test(f.path)) continue;
      const lines = f.text.split("\n");
      const total = f.text.endsWith("\n") ? lines.length - 1 : lines.length;
      if (total > MAX_LINES) {
        // The baseline value is the file's current length, so growth is a regression.
        r.counts[`lines|${f.path}`] = total;
        r.violations.push({ key: `lines|${f.path}`, file: f.path, line: MAX_LINES + 1, message: `${total} lines (cap ${MAX_LINES}); split it, do not grow it` });
      }
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].length > MAX_LINE_LENGTH) r.add(`long|${f.path}`, f.path, i + 1, `line is ${lines[i].length} characters (cap ${MAX_LINE_LENGTH})`);
      }
    }
    return r.done();
  },
};
