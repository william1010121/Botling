import { stageChartPreviewRuntime } from "./scripts/chart-preview-runtime.mjs";
import { packageAgyHelper, placeAgyHelper } from './scripts/package-agy-helper.mjs';
// Bundles Botling 3: main-v3 (CJS, Node), preload (CJS, sandboxed), core & server (CJS, Node),
// renderer (IIFE, browser: the React app page) and the chat frame (IIFE: Web/src's chat page,
// unchanged, plus the desktop's additions). Output goes to out/, which is not committed.
//
// Web/src is bundled from its sources here; its packages (markdown-it, KaTeX, CodeMirror) come
// from desktop/node_modules at the versions Web/package.json pins, so Web/ needs no install.
import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildRenderer, readCharacters } from "./build-renderer.mjs";
import { buildPreloads } from "./build-preloads.mjs";
import { buildBuiltinPlugins, buildBundle } from "./build-builtin-plugins.mjs";
import { buildWebRemote } from "./web-remote/build.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const versionDefine = (root) => ({ __BOTLING_BUILD_VERSION__: JSON.stringify(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version) });
// Keep dependency module identities under node_modules even when link-deps.sh points to a
// lockfile-specific cache. Fix the working directory too, so emitted paths do not depend on cwd.
export function buildMainV3({ root = here, outfile = join(root, "out/main-v3/main.cjs"), write = true, metafile = false } = {}) {
  root = resolve(root);
  outfile = resolve(outfile);
  return build({
    absWorkingDir: root, preserveSymlinks: true,
    bundle: true, platform: "node", format: "cjs", target: "node22", sourcemap: "linked", legalComments: "eof",
    entryPoints: [join(root, "src/main-v3/main.ts")], outfile, external: ["electron", "original-fs"],
    write, metafile, define: versionDefine(root),
  });
}

/**
 * The chat diagram worker (src/chat-visual/worker.ts → <outdir>/chat-diagram.cjs, started by src/main/chat-diagram.ts) with
 * the fonts, HarfBuzz subsetter and licence notices it reads beside itself (assets/chat-visual). Shipped beside app.asar.
 */
export async function buildChatVisual(root = here, outdir = join(root, "out/chat-visual")) {
  await buildBundle(root, outdir, { entry: "src/chat-visual/worker.ts", outfile: "chat-diagram.cjs", minify: true, cssAsText: true, notices: "THIRD_PARTY_LICENSES.txt" });
  const assets = join(root, "assets/chat-visual");
  cpSync(assets, join(outdir, "assets"), { recursive: true, filter: (path) => !path.endsWith("NOTICE") && !path.endsWith("plotly.min.js.br") });
  cpSync(join(assets, "NOTICE"), join(outdir, "NOTICE"));
}

async function buildAll() {
const out = join(here, "out");
if (process.argv.includes("--watch")) throw new Error("Use npm run renderer:watch; the full build is not a process watcher");
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "renderer"), { recursive: true });
stageChartPreviewRuntime(here, out);

const web = join(here, "..", "Web");
const node = { bundle: true, platform: "node", format: "cjs", target: "node22", sourcemap: "linked", legalComments: "eof" };
await Promise.all([
  buildMainV3(),
  // The shell's preload and the native chat editor's (build-preloads.mjs; also `npm run preload:build`).
  buildPreloads({ root: here, outdir: join(out, "preload") }),
  build({ ...node, entryPoints: [join(here, "src/core/main.ts")], outfile: join(out, "core/main.cjs") }),
  // botlingd, Botling 3's server (src/server/main.ts): the 2.x core inside it, run under Node or Electron as Node.
  build({ ...node, define: versionDefine(here), entryPoints: [join(here, "src/server/main.ts")], outfile: join(out, "server/main.cjs") }),
  // `botling run`: one task with no GUI under plain Node, driving the core above (src/cli/run.ts, docs/headless-run.md).
  build({ ...node, entryPoints: [join(here, "src/cli/run.ts")], outfile: join(out, "cli/run.cjs") }),
  // The plugin host: Web/host/src/host.ts unchanged
  // (its own process, started by the core; see src/core/plugins/host-client.ts).
  build({ entryPoints: [join(web, "host/src/host.ts")], bundle: true, platform: "node", format: "esm", target: "node20", legalComments: "eof", outfile: join(out, "host/host.mjs") }),
  // The same host in an Electron utility process (main starts it; it talks over a MessagePort).
  build({ entryPoints: [join(here, "src/host/utility.ts")], bundle: true, platform: "node", format: "esm", target: "node20", legalComments: "eof", outfile: join(out, "host/host-utility.mjs") }),
  // `ccb plugin check` for Maintainer (the checks the registry runs), as a small command.
  build({ ...node, entryPoints: [join(here, "src/core/plugins/check-cli.ts")], outfile: join(out, "host/check-plugin.cjs") }),
  // Remote v1 (docs/remote-v1.md): the host agent (outbound to a self-owned relay, botlingd's local socket as remote-v1),
  // the relay itself and the page it serves. None of them runs unless started by hand.
  build({ ...node, define: versionDefine(here), entryPoints: [join(here, "src/remote/agent-main.ts")], outfile: join(out, "remote/agent.cjs") }),
  build({ ...node, entryPoints: [join(here, "../relay/src/main.ts")], outfile: join(out, "relay/main.cjs") }),
  buildWebRemote({ outdir: join(out, "web-remote") }),
  buildRenderer({ root: here }),
  // The hidden page main makes a large picture's copy for the model in (src/main/model-picture.ts).
  build({ bundle: true, platform: "browser", format: "iife", target: "chrome130", legalComments: "eof", entryPoints: [join(here, "src/renderer/model-picture.ts")], outfile: join(out, "model-picture/page.js") }),
  // The first-party plugins (builtin-plugins/: ccb-latex, botling.cards, botling.design), shipped beside app.asar.
  buildBuiltinPlugins({ root: here, outdir: join(out, "builtin-plugins") }),
  buildChatVisual(here, join(out, "chat-visual")),
]);
// The bundled defaults botlingd seeds (also shipped beside app.asar).
cpSync(join(here, "common-skills"), join(out, "common-skills"), { recursive: true });
// Standalone Markdown pages embed KaTeX fonts under their existing no-network policy.
const katexDist = join(here, "node_modules/katex/dist");
const markdownKatex = join(out, "markdown/katex");
mkdirSync(markdownKatex, { recursive: true });
cpSync(join(katexDist, "katex.min.css"), join(markdownKatex, "katex.min.css"));
cpSync(join(katexDist, "fonts"), join(markdownKatex, "fonts"), {
  recursive: true, filter: path => path.endsWith("fonts") || path.endsWith(".woff2"),
});
cpSync(join(katexDist, "../LICENSE"), join(markdownKatex, "LICENSE"));
packageAgyHelper(here);
// The bots' Cute pictures beside the core, for plugins' `workspace.face` (src/core/faces.ts).
writeFileSync(join(out, "core", "characters.json"), JSON.stringify(readCharacters(here)));
// botlingd runs the same core from out/server/: the files the core reads beside itself go there too.
cpSync(join(out, "core", "characters.json"), join(out, "server", "characters.json"));
// The Antigravity file helper (data, see packageAgyHelper) goes beside every bundle that reads it: server and, for the packaged app's `--botlingd`, main-v3.
placeAgyHelper(out);
console.log("built out/");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildAll();
