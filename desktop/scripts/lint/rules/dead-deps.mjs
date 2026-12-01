// A dependency of desktop/package.json that nothing mentions fails, unless it is already in the baseline.
// "Mentioned" = imported/required in a scanned source, or named in any tracked file of desktop/ or Web/ (scripts,
// configs, workflows) other than the package manifests; @types/x counts as used when x is, or tsconfig `types` names it.
import { makeResult } from "../lib.mjs";

export default {
  id: "dead-deps",
  description: "desktop/package.json dependencies that nothing uses",
  granular: true,
  run(files, ctx) {
    const r = makeResult();
    const pkg = ctx.desktopPackage;
    if (!pkg) return r.done();
    const haystack = [...files.map((f) => f.text), ...(ctx.extraTexts ?? [])].join("\n");
    const scripts = Object.values(pkg.scripts ?? {}).join("\n");
    const used = (name) => {
      const quoted = new RegExp(`["'\`]${escape(name)}(?:["'\`/]|$)`).test(haystack);
      if (quoted) return true;
      if (new RegExp(`(?:^|[\\s;&|])${escape(name.replace(/^@[^/]+\//, ""))}(?:\\s|$)`, "m").test(scripts)) return true;
      return false;
    };
    for (const section of ["dependencies", "devDependencies"]) {
      for (const name of Object.keys(pkg[section] ?? {})) {
        let ok = used(name);
        if (!ok && name.startsWith("@types/")) {
          const base = name.slice("@types/".length).replace("__", "/");
          ok = used(base) || used(`@${base}`) || (ctx.tsconfigTypes ?? []).includes(base) || (ctx.tsconfigTypes ?? []).includes(name.slice(7));
        }
        if (!ok) r.add(name, "desktop/package.json", 1, `${section}.${name} is not imported or referenced anywhere`);
      }
    }
    return r.done();
  },
};

function escape(s) {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}
