// Builds the inline-card preview page: Web/preview/inline-cards.ts (the real card modules) with the chat page's own chat.css.
//   node Web/preview/build.mjs <outdir>   then open <outdir>/index.html?page=chat|states|cards&theme=light|dark
import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inlineTokens } from "../kit/build.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(process.argv[2] ?? join(here, "out"));
mkdirSync(out, { recursive: true });
await build({ entryPoints: [join(here, "inline-cards.ts")], bundle: true, format: "iife", platform: "browser", target: "es2022", outfile: join(out, "preview.js"), absWorkingDir: here, preserveSymlinks: true });
const chatCss = join(here, "../src/chat.css");
writeFileSync(join(out, "chat.css"), inlineTokens(readFileSync(chatCss, "utf8"), chatCss));
writeFileSync(join(out, "index.html"), `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><title>Inline cards</title><link rel="stylesheet" href="chat.css"><style>body{overflow:auto;height:auto;display:block}#messages{min-height:0;justify-content:flex-start}</style></head><body><main id="scroller"><div id="messages" role="log"></div></main><script src="preview.js"></script></body></html>`);
console.log("built", out);
