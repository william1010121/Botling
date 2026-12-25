// Builds remote v1's page (docs/remote-v1.md) into <outdir>: index.html, app.js (one IIFE, no third-party code),
// remote.css, manifest.webmanifest, card.html (the sandboxed chart frame), sw.js (keeps those for opening offline), and
// katex.js, katex.css and fonts/ (formulas: loaded at the first one, kept by sw.js once used),
// pdfview.js with pdf.worker.js and, in cmaps/ and standard_fonts/, what a PDF may not embed (the PDF preview: not kept by
// sw.js). The relay serves these files and no others (relay/src/server.ts PAGE_FILES, PDF_DATA).
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeServiceWorker } from "./sw-build.mjs";

const here = dirname(fileURLToPath(import.meta.url));

export async function buildWebRemote({ outdir }) {
  mkdirSync(outdir, { recursive: true });
  await build({ entryPoints: [join(here, "src/main.ts")], bundle: true, format: "iife", platform: "browser", target: ["safari16", "chrome120"], minify: true, legalComments: "none", outfile: join(outdir, "app.js") });
  // The PDF preview, loaded only when a PDF is opened: pdf.js (Apache-2.0, its build for older browsers) and its worker.
  await build({ entryPoints: [join(here, "src/pdf-view.ts")], bundle: true, format: "esm", platform: "browser", target: ["safari16", "chrome120"], minify: true, legalComments: "inline", external: ["node:*", "fs", "http", "https", "url", "canvas", "@napi-rs/canvas"], outfile: join(outdir, "pdfview.js") });
  const require = createRequire(import.meta.url);
  cpSync(require.resolve("pdfjs-dist/legacy/build/pdf.worker.min.mjs"), join(outdir, "pdf.worker.js"));
  const pdfjs = dirname(require.resolve("pdfjs-dist/package.json"));
  for (const dir of ["cmaps", "standard_fonts"]) cpSync(join(pdfjs, dir), join(outdir, dir), { recursive: true });
  await buildMath(outdir, require);
  for (const file of ["index.html", "remote.css", "manifest.webmanifest", "card.html"]) cpSync(join(here, file), join(outdir, file));
  stampVersion(outdir);
  writeServiceWorker(outdir);
}

/** The formula typesetter (KaTeX, MIT; its fonts, SIL OFL) with its stylesheet and woff2 fonts, the page's own files. */
async function buildMath(outdir, require) {
  await build({ entryPoints: [join(here, "src/katex-view.ts")], bundle: true, format: "esm", platform: "browser", target: ["safari16", "chrome120"], minify: true, legalComments: "inline", outfile: join(outdir, "katex.js") });
  // The -swap sheet: a font still on its way never hides a formula. Every browser here takes woff2, the only one kept.
  const sheet = require.resolve("katex/dist/katex-swap.min.css");
  writeFileSync(join(outdir, "katex.css"), readFileSync(sheet, "utf8").replace(/,url\([^)]*\.(?:woff|ttf)\) format\("(?:woff|truetype)"\)/g, ""));
  cpSync(join(dirname(sheet), "fonts"), join(outdir, "fonts"), { recursive: true, filter: (from) => !/\.(?:woff|ttf)$/.test(from) });
}

/** The version the settings page shows, put into app.js: a hash of the page's own files (no date: same files, same version). */
function stampVersion(outdir) {
  const app = join(outdir, "app.js");
  const hash = createHash("sha256");
  for (const file of ["app.js", "index.html", "remote.css", "card.html", "manifest.webmanifest", "katex.js", "katex.css"]) hash.update(readFileSync(join(outdir, file)));
  writeFileSync(app, readFileSync(app, "utf8").replaceAll("__BOTLING_PAGE_VERSION__", hash.digest("hex").slice(0, 8)));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await buildWebRemote({ outdir: process.argv[2] ?? join(here, "..", "out", "web-remote") });
