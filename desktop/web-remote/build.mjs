// Builds remote v1's page (docs/remote-v1.md) into <outdir>: index.html, app.js (one IIFE, no third-party code),
// remote.css, manifest.webmanifest, card.html (the sandboxed chart frame). The relay serves exactly these files (relay/src/server.ts PAGE_FILES).
import { build } from "esbuild";
import { cpSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export async function buildWebRemote({ outdir }) {
  mkdirSync(outdir, { recursive: true });
  await build({ entryPoints: [join(here, "src/main.ts")], bundle: true, format: "iife", platform: "browser", target: ["safari16", "chrome120"], minify: true, legalComments: "none", outfile: join(outdir, "app.js") });
  for (const file of ["index.html", "remote.css", "manifest.webmanifest", "card.html"]) cpSync(join(here, file), join(outdir, file));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await buildWebRemote({ outdir: process.argv[2] ?? join(here, "..", "out", "web-remote") });
