// Writes <outdir>/sw.js (web-remote/sw.js) once the page's other files are there (build.mjs; apart from it so a test can
// run it without esbuild).
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** sw.js with the hashes of this build's files above it: its version is theirs and its own. */
export function writeServiceWorker(outdir) {
  const sha = (data) => createHash("sha256").update(data).digest("hex");
  const files = Object.fromEntries(["index.html", "app.js", "remote.css", "manifest.webmanifest", "card.html"].map((name) => [name, sha(readFileSync(join(outdir, name)))]));
  // The formula files, kept only once used.
  const fonts = existsSync(join(outdir, "fonts")) ? readdirSync(join(outdir, "fonts")).sort().map((name) => `fonts/${name}`) : [];
  const lazy = Object.fromEntries(["katex.js", "katex.css", ...fonts].filter((name) => existsSync(join(outdir, name))).map((name) => [name, sha(readFileSync(join(outdir, name)))]));
  const source = readFileSync(join(here, "sw.js"), "utf8");
  const version = sha(JSON.stringify(files) + JSON.stringify(lazy) + source).slice(0, 16);
  writeFileSync(join(outdir, "sw.js"), `const VERSION = ${JSON.stringify(version)};\nconst FILES = ${JSON.stringify(files)};\nconst LAZY = ${JSON.stringify(lazy)};\n${source}`);
}
