// Layering: contract <- protocol <- core / server / fe-link <- main, main-v3, renderer. Today's violations are a per-edge
// allowlist in baseline.json that may only shrink; a new edge fails.
import { importsOf, isTestFile, makeResult, resolveRelative } from "../lib.mjs";

const D = "desktop/src/";
const edgeRules = [
  { id: "core-up", why: "core must not import renderer, main, main-v3 or Web", from: (p) => p.startsWith(`${D}core/`), to: (t) => /^(desktop\/src\/(renderer|main|main-v3)|Web)(\/|$)/.test(t) },
  { id: "main-renderer", why: "main / main-v3 must not import renderer", from: (p) => /^desktop\/src\/main(-v3)?\//.test(p), to: (t) => t.startsWith(`${D}renderer/`) },
  { id: "agent-up", why: "core/agent must not import core/bot, core/server or core/prompt-arch", from: (p) => p.startsWith(`${D}core/agent/`), to: (t) => /^desktop\/src\/core\/(bot|server|prompt-arch)(\/|$)/.test(t) },
  { id: "web-desktop", why: "Web/src must not import desktop (except the import-free desktop/src/contract/duration, cron and efforts)", from: (p) => p.startsWith("Web/src/"), to: (t) => t.startsWith("desktop/") && !/^desktop\/src\/contract\/(?:duration|cron|efforts)(\.ts)?$/.test(t) },
  // P1/P2: the host's event names and the plugin method table live in desktop/src/contract/ (core may not import Web/); these two files are the only contract entries.
  // core/durable/atomic is the third: plugin storage must be saved with the one atomic writer (portable Node; it imports only core/error-text).
  { id: "web-host-desktop", why: "Web/host may import only desktop/src/contract/plugin-events, plugin-api-table and core/durable/atomic", from: (p) => p.startsWith("Web/host/"), to: (t) => t.startsWith("desktop/") && !/^desktop\/src\/(?:contract\/plugin-(?:events|api-table)|core\/durable\/atomic)(\.ts)?$/.test(t) },
  { id: "plugin-host", why: "built-in plugins must not import Web/src, Web/host or desktop/src (use the plugin API)", from: (p) => p.startsWith("desktop/builtin-plugins/"), to: (t) => /^(Web\/src|Web\/host|desktop\/src)(\/|$)/.test(t) },
  { id: "src-plugin", why: "desktop/src must not import a plugin's src", from: (p) => p.startsWith(D), to: (t) => /^desktop\/builtin-plugins\/[^/]+\/src\//.test(t) },
];

export default {
  id: "layer-imports",
  description: "Import direction between layers (per-edge allowlist, only shrinks)",
  granular: true,
  run(files) {
    const r = makeResult();
    for (const f of files) {
      if (isTestFile(f.path)) continue;
      const rules = edgeRules.filter((e) => e.from(f.path));
      if (rules.length === 0) continue;
      for (const imp of importsOf(f.text)) {
        const target = resolveRelative(f.path, imp.spec);
        if (!target) continue;
        for (const e of rules) {
          if (e.to(target)) r.add(`${e.id}|${f.path}|${target}`, f.path, imp.line, `${e.why}: imports ${target}`);
        }
      }
    }
    return r.done();
  },
};
