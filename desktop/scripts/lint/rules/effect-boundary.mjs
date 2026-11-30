// Effect runs go through the shared runtime in core/effect/runtime.ts; `Effect.sync` is not for wrapping sync code for form.
// Counts over non-test desktop/src (only down).
import { isTestFile, lineOf, makeResult } from "../lib.mjs";

const RUN = /\bEffect\.(?:runPromise|runSync)\(/g;
const SYNC = /\bEffect\.sync\(/g;

export default {
  id: "effect-boundary",
  description: "Effect.runPromise/runSync outside core/effect/, and Effect.sync (only down)",
  run(files) {
    const r = makeResult();
    for (const f of files) {
      if (!f.path.startsWith("desktop/src/") || isTestFile(f.path) || !f.text.includes("Effect.")) continue;
      if (!f.path.startsWith("desktop/src/core/effect/")) {
        RUN.lastIndex = 0;
        for (let m = RUN.exec(f.text); m; m = RUN.exec(f.text)) r.add("run-outside-runtime", f.path, lineOf(f.text, m.index), "Effect run outside core/effect/: use the shared runtime");
      }
      SYNC.lastIndex = 0;
      for (let m = SYNC.exec(f.text); m; m = SYNC.exec(f.text)) r.add("effect-sync", f.path, lineOf(f.text, m.index), "Effect.sync: do not wrap synchronous code for form");
    }
    return r.done();
  },
};
