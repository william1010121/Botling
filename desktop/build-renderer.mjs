// Renderer-only builds never remove out/ or touch main, core, preloads or the plugin host.
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { brotliDecompressSync } from "node:zlib";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inlineTokens } from "../Web/kit/build.mjs";
import { FE_MANIFEST_FILE, feBuildManifestFile } from "./fe-build-manifest.mjs";
import { feManifestDefine } from "./fe-manifest-define.mjs";
import { PLOTLY_RENDER_SOURCE } from "./builtin-plugins/botling.report/src/lib/plotly-runtime.ts";
import { PAGE_ASSETS, PLOTLY_ASSET, PLOTLY_FRAME } from "./fe-shell-manifest.mjs";

export const desktopRoot = dirname(fileURLToPath(import.meta.url));
/** The bot look "Cute"'s pictures (base64 PNG by character and expression): bundled into the page, and
 * beside the core for plugins' `workspace.face` (core/faces.ts). A missing one draws the original look. */
export function readCharacters(root = desktopRoot) {
  const characters = {};
  const art = join(root, "assets/avatars-static");
  for (const character of ["claude", "gpt", "gemini"]) {
    characters[character] = {};
    for (const expression of ["idle", "working", "thinking", "sleepy"]) {
      try { characters[character][expression] = readFileSync(join(art, character, `${expression}.png`)).toString("base64"); } catch { /* original look */ }
    }
  }
  return characters;
}
/** Builds the desktop renderer shell (renderer.js) and chat frame (chat.js) along with their HTML/CSS assets and FE manifest. */
export async function buildRenderer({ root = desktopRoot, outdir = join(root, "out/renderer"), development = false } = {}) {
  outdir = resolve(outdir);
  const repo = resolve(root, ".."), nodePaths = [join(root, "node_modules")];
  const characters = readCharacters(root);
  // The in-page plugins this build ships (M7-10a). The same bytes go into the bundle (the window's CSP forbids
  // fetching them) and into fe-build-manifest.json.
  const feManifest = feBuildManifestFile(root, undefined, { requireMinFeVersion: true });
  // "empty-glob": the in-page plugin folder (shell/inpage-bundled.ts) has no plugin yet.
  const browser = { bundle: true, format: "iife", target: "chrome130", minify: !development,
    sourcemap: "linked", legalComments: "eof", write: false, nodePaths, logOverride: { "empty-glob": "silent" } };
  const bundles = await Promise.all([
    build({ ...browser, entryPoints: [join(root, "src/renderer/main.tsx")], outfile: join(outdir, "renderer.js"),
      jsx: "automatic", define: { ...feManifestDefine(feManifest), "process.env.NODE_ENV": JSON.stringify(development ? "development" : "production"), __CHARACTERS__: JSON.stringify(characters) } }),
    build({ ...browser, entryPoints: [join(root, "src/renderer/chat-frame/entry.ts")], outfile: join(outdir, "chat.js"),
      define: { __BOARD_SOURCE__: '""' } }),
  ]);
  // Read every input before publication. A syntax/missing-asset error keeps the last successful build.
  const files = new Map(bundles.flatMap(result => result.outputFiles.map(file => [file.path, file.contents])));
  // Linked from index.html. Never `import` CSS from the TSX: esbuild would emit it as renderer.css,
  // which no page links.
  for (const { from, to, tokens, append } of PAGE_ASSETS) {
    const source = join(repo, from);
    let content = tokens ? Buffer.from(inlineTokens(readFileSync(source, "utf8"), source)) : readFileSync(source);
    if (append) content = Buffer.concat([content, Buffer.from("\n"), readFileSync(join(repo, append))]);
    files.set(join(outdir, to), content);
  }
  // A single offline document. The script hash covers both trusted inputs and
  // the outer chat CSP can keep forbidding inline scripts.
  if (existsSync(join(repo, PLOTLY_FRAME))) {
    const script = (brotliDecompressSync(readFileSync(join(repo, PLOTLY_ASSET))).toString("utf8")
      + "\n;" + PLOTLY_RENDER_SOURCE + "\n" + readFileSync(join(repo, PLOTLY_FRAME), "utf8")).replace(/<\/script/gi, "<\\/script");
    const hash = createHash("sha256").update(script).digest("base64");
    const csp = `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; img-src data: blob:; base-uri 'none'; form-action 'none'`;
    files.set(join(outdir, "plotly.html"), Buffer.from(`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><body><div id="chart"></div><script>${script}</script>`));
  }
  files.set(join(outdir, FE_MANIFEST_FILE), feManifest);
  for (const [file, contents] of files) {
    mkdirSync(dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    try { writeFileSync(temporary, contents); renameSync(temporary, file); }
    finally { rmSync(temporary, { force: true }); }
  }
  return outdir;
}

// Poll source metadata: works across editor atomic-save/rename and newly created directories,
// requires no HTTP server, injected script, socket or change to either renderer's CSP.
export function rendererStamp(root = desktopRoot) {
  const rows = [];
  const visit = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) {
        const stat = statSync(file);
        rows.push(`${file}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`);
      }
    }
  };
  for (const directory of ["src", "../Web/src", "../Web/kit/generated",
    "assets/avatars-static", "builtin-plugins/botling.report/src/lib", "builtin-plugins/botling.report/assets"]) visit(join(root, directory));
  return rows.sort().join("\n");
}
export async function watchRenderer({ root = desktopRoot, outdir = join(root, "out/renderer"), interval = 300,
  onBuild = directory => console.log(`[renderer] ready: ${directory} — Cmd+R reloads the shell; native chat stays alive`),
  onError = error => console.error(`[renderer] build failed; keeping last successful output: ${error.message}`) } = {}) {
  let stopped = false, timer, previous;
  const tick = async () => {
    if (stopped) return;
    try {
      const stamp = rendererStamp(root);
      if (stamp !== previous) {
        previous = stamp;
        await buildRenderer({ root, outdir, development: true });
        onBuild(resolve(outdir));
      }
    } catch (error) { onError(error); }
    if (!stopped) timer = setTimeout(tick, interval);
  };
  await tick();
  return () => { stopped = true; clearTimeout(timer); };
}
