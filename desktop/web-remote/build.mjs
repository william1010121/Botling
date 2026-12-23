// Builds remote v1's page (docs/remote-v1.md) into <outdir>: index.html, app.js (one IIFE, no third-party code),
// remote.css, manifest.webmanifest, card.html (the sandboxed chart frame), sw.js (keeps those for opening offline), and
// pdfview.js with pdf.worker.js (the PDF preview: not kept by sw.js). The relay serves exactly these files (relay/src/server.ts PAGE_FILES).
import { build } from "esbuild";
import { cpSync, mkdirSync } from "node:fs";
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
  cpSync(createRequire(import.meta.url).resolve("pdfjs-dist/legacy/build/pdf.worker.min.mjs"), join(outdir, "pdf.worker.js"));
  for (const file of ["index.html", "remote.css", "manifest.webmanifest", "card.html"]) cpSync(join(here, file), join(outdir, file));
  writeServiceWorker(outdir);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await buildWebRemote({ outdir: process.argv[2] ?? join(here, "..", "out", "web-remote") });
