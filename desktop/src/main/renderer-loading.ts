// Keep packaged builds on their bundled assets. An external renderer or preload directory is an
// explicit developer launch option for source runs only.
import { HTML_DATA_PATH } from "../contract/html-render";
import { INLINE_VISUAL_URLS, PASSIVE_CHAT_QUERY } from "../editor-host-wire";
import { isAbsolute, join, resolve } from "node:path";
import { statSync } from "node:fs";
import { validateRendererDirectory } from "../../renderer-config.mjs";
/** What the chat origin serves from out/renderer: the page, its script and styles (the rest is the shell's; KaTeX's files are the built-in ccb-latex plugin's, under /plugin-files/). */
export const CHAT_FILES = /^\/(?:(?:plotly|block)\.html|chat\.html|chat\.js|chat\.js\.map|chat\.css|frame\.css)$/;
export const CHAT_CSP = [
  "default-src 'none'", "script-src 'self' blob:", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "font-src 'self' data:",
  "media-src 'self' data: blob:", `frame-src botling-card: ${INLINE_VISUAL_URLS.join(" ")}`, `connect-src botling-chat://chat${HTML_DATA_PATH}`,
    "base-uri 'none'", "form-action 'none'", "object-src 'none'",
].join("; ");

/** A visual asset may only be put in a child frame by that child's trusted chat parent. */
export function allowInlineVisualNavigation(parentIsChat: boolean, parent: object | null, initiator: unknown): boolean {
  return parentIsChat && initiator === parent;
}

/** The native shell can embed the parent chat (passive) while the native editor displays a second chat beside it. */
export function allowShellChatNavigation({ navigation, chatUrl, native, shell }: {
  navigation: { url: string; frame?: { parent: object | null } | null; initiator?: object | null };
  chatUrl: string; native: boolean; shell: object;
}): boolean {
  const { url, frame, initiator } = navigation;
  if (frame?.parent !== shell || (initiator != null && initiator !== shell)) return false;
  if (!native) return url === chatUrl || url.startsWith(`${chatUrl}?`);
  return url.startsWith(`${chatUrl}?panel=`) || url === `${chatUrl}?${PASSIVE_CHAT_QUERY}`;
}

export interface RendererFiles { directory: string; development: boolean }
export function rendererFiles(root: string, packaged: boolean, argv: string[]): RendererFiles {
  const bundled = { directory: join(root, "out", "renderer"), development: !packaged };
  // Packaged builds always serve their bundled assets, regardless of flags.
  if (packaged) return bundled;
  const flag = "--botling-renderer-dir=";
  const argument = argv.find(arg => arg.startsWith(flag));
  if (argument !== undefined) return { directory: validateRendererDirectory(argument.slice(flag.length)), development: true };
  return bundled;
}
/** Existing protocol handlers still choose the allowed file and CSP; only development caching differs. */
export function rendererResponse(response: Response, development: boolean, csp?: string): Response {
  const headers = new Headers(response.headers);
  if (csp) headers.set("Content-Security-Policy", csp);
  if (development) headers.set("Cache-Control", "no-store");
  return new Response(response.body, { status: response.status, headers });
}
/** Preloads run again whenever their page reloads, so a developer preload build (`npm run
 * preload:build -- --outdir=…`) takes effect on the next shell Cmd+R or Reload Chat Page. Source
 * runs only, an absolute complete build. */
export function preloadFiles(root: string, packaged: boolean, argv: string[]): { directory: string } {
  const bundled = { directory: join(root, "out", "preload") };
  if (packaged) return bundled;
  const flag = "--botling-preload-dir=";
  const argument = argv.find(arg => arg.startsWith(flag));
  if (argument === undefined) return bundled;
  const directory = argument.slice(flag.length);
  if (!isAbsolute(directory)) throw new Error("--botling-preload-dir must be an absolute preload build directory");
  for (const name of ["preload.cjs", "editor-host.cjs"]) {
    try { if (statSync(join(directory, name)).isFile()) continue; } catch { /* report the build action */ }
    throw new Error(`Missing preload ${name}; run npm run preload:build in desktop/ first`);
  }
  return { directory: resolve(directory) };
}
