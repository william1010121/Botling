// Renderer-only builds never remove out/ or touch main, core, preloads or the plugin host.
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { brotliDecompressSync } from "node:zlib";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inlineTokens } from "../Web/kit/build.mjs";
import { FE_MANIFEST_FILE, feBuildManifestFile } from "./fe-build-manifest.mjs";
import { feManifestDefine } from "./fe-manifest-define.mjs";
import { writeFileAtomic } from "./scripts/lib/atomic-write.mjs";
import { PLOTLY_RENDER_SOURCE } from "./builtin-plugins/botling.report/src/lib/plotly-runtime.mts";
import { findMinFeVersion, fsTree, PAGE_ASSETS, PLOTLY_ASSET, PLOTLY_FRAME, HISTORY_DIR, HISTORY_NAMES } from "./fe-shell-manifest.mjs";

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
/** Hash the trusted script after applying HTML script-data escaping. Input data arrives later over a port. */
function sandboxDocument(script, body, styles = "") {
  script = script.replace(/<\/script/gi, "<\\/script");
  const hash = createHash("sha256").update(script).digest("base64");
  const csp = `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; img-src data: blob:; base-uri 'none'; form-action 'none'`;
  return Buffer.from(`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">${styles}<body>${body}<script>${script}</script>`);
}
/** Builds the desktop renderer shell (renderer.js) and chat frame (chat.js) along with their HTML/CSS assets and FE manifest. */
export async function buildRenderer({ root = desktopRoot, outdir = join(root, "out/renderer"), development = false } = {}) {
  outdir = resolve(outdir);
  const repo = resolve(root, ".."), nodePaths = [resolve(root, "node_modules")];
  const characters = readCharacters(root);
  const history = Object.fromEntries(HISTORY_NAMES.flatMap((name) => {
    const file = join(repo, HISTORY_DIR, name + ".html");
    return existsSync(file) ? [[name, readFileSync(file, "utf8")]] : [];
  }));
  // The manifest needs the build's metafile, and the shell reads it without a fetch. Reserve unmapped
  // lines for a wrapper that passes the manifest into the shell. The chat output keeps the comments.
  const manifestBinding = "__BOTLING_EMBEDDED_FE_MANIFEST__";
  const manifestBanner = "// FE manifest scope";
  const manifestFooter = "// FE manifest argument";
  // "empty-glob": the in-page plugin folder (shell/inpage-bundled.ts) has no plugin yet.
  const bundle = await build({
    absWorkingDir: realpathSync.native(repo), outdir, write: false, metafile: true, bundle: true,
    format: "iife", target: "chrome130", minify: !development, jsx: "automatic",
    sourcemap: "linked", legalComments: "eof", nodePaths, logOverride: { "empty-glob": "silent" },
    entryPoints: {
      renderer: resolve(root, "src/renderer/main.tsx"),
      chat: resolve(root, "src/renderer/chat-frame/entry.ts"),
    },
    banner: { js: manifestBanner },
    footer: { js: manifestFooter },
    define: {
      __FE_MANIFEST__: manifestBinding,
      "process.env.NODE_ENV": JSON.stringify(development ? "development" : "production"),
      __CHARACTERS__: JSON.stringify(characters),
      __BOARD_SOURCE__: '""',
      __HISTORICAL_INLINE_TEMPLATES__: JSON.stringify(history),
    },
  }).catch(error => {
    // The manifest check used to run first. Preserve its diagnostic when both inputs are invalid.
    if (findMinFeVersion(fsTree(repo)) === null) {
      throw new Error("MIN_FE_VERSION is not defined exactly once under desktop/src", { cause: error });
    }
    throw error;
  });
  const feManifest = feBuildManifestFile(root, repo, {
    requireMinFeVersion: true,
    inputPaths: Object.keys(bundle.metafile.inputs),
  });
  const { __FE_MANIFEST__: manifestLiteral } = feManifestDefine(feManifest);
  const rendererPath = join(outdir, "renderer.js");
  const renderer = bundle.outputFiles.find(file => file.path === rendererPath)?.text ?? "";
  const footerStart = renderer.lastIndexOf(`
${manifestFooter}
`) + 1;
  if (!renderer.startsWith(`${manifestBanner}
`) || footerStart === 0) {
    throw new Error("renderer.js is missing its FE manifest placeholders");
  }
  const withManifest = `((${manifestBinding}) => {${renderer.slice(manifestBanner.length, footerStart)}`
    + `})(${manifestLiteral});${renderer.slice(footerStart + manifestFooter.length)}`;
  // Read every input before publication. A syntax/missing-asset error keeps the last successful build.
  const files = new Map(bundle.outputFiles.map(file => [file.path, file.contents]));
  files.set(rendererPath, Buffer.from(withManifest));
  // Linked from index.html. Never `import` CSS from the TSX: esbuild would emit it as renderer.css,
  // which no page links.
  for (const { from, to, tokens, append } of PAGE_ASSETS) {
    const source = join(repo, from);
    let content = tokens ? Buffer.from(inlineTokens(readFileSync(source, "utf8"), source)) : readFileSync(source);
    if (append) content = Buffer.concat([content, Buffer.from("\n"), readFileSync(join(repo, append))]);
    files.set(join(outdir, to), content);
  }
  // TODO: v3 核心退役時一併移除 (remove with the v3 core): plotly.html and block.html, the inline ```plotly / ```block frames
  // (Web/src/inline-visual-frame.ts). Core v5 shows the same visuals as `html_render` cards (main-v3/v5-adapter/html-renders.ts).
  if (existsSync(join(repo, PLOTLY_FRAME))) {
    const script = brotliDecompressSync(readFileSync(join(repo, PLOTLY_ASSET))).toString("utf8")
      + "\n;" + PLOTLY_RENDER_SOURCE + "\n" + readFileSync(join(repo, PLOTLY_FRAME), "utf8");
    files.set(join(outdir, "plotly.html"), sandboxDocument(script, '<div id="chart"></div>'));
  }
  if (history["inline-report-block"]) {
    const source = history["inline-report-block"];
    const body = source.replace(/<script>[\s\S]*<\/script>/, "");
    const script = source.match(/<script>([\s\S]*)<\/script>/)[1];
    const tokens = readFileSync(join(repo, "Web/src/tokens.css"), "utf8");
    const frameStyles = `html,body{margin:0;overflow:hidden}
      html:not([data-theme="light"]){color-scheme:dark}
      .ib{padding:0}
      .ib .blk:not(.plain):not(.blk-prose):not(.blk-callout):not(.blk-quote):not(.blk-sources):not(.blk-error){background:transparent;border:0;border-radius:0;padding:0}
      .ib .bh{align-items:flex-start;flex-direction:column;gap:3px;padding-right:76px}
      .ib .bh p{color:var(--muted);max-width:100%;text-align:left}
      .ib .bh h3{font-weight:650}
    `;
    files.set(join(outdir, "block.html"), sandboxDocument("window.ccbFencedBlock = true;\n" + script, body + `<style>${frameStyles}</style>`, `<style>${tokens}</style>`));
  }
  files.set(join(outdir, FE_MANIFEST_FILE), feManifest);
  for (const [file, contents] of files) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileAtomic(file, contents);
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
    "assets/avatars-static", "builtin-plugins/botling.report/src/lib", "builtin-plugins/botling.report/assets", "builtin-plugins/botling.cards/history"]) visit(join(root, directory));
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
