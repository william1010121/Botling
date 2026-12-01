// The content reference of a plugin's web bundle and the refusal that goes with it. Both sides use these: the renderer's row loader
// (`renderer/shell/row-loader.ts`) and the main process's bundle readers (`main-v3/*`), so main never
// imports renderer code. Pure: no I/O, no DOM, no Node built-ins.

/** The largest web bundle: the same cap the server keeps (server/content/plugin-bundle.ts) and `plugins.web` allows. */
export const MAX_BUNDLE_BYTES = 5_000_000;

/** `files.web` as M7-09a writes it. */
export const WEB_REF = /^sha256:[0-9a-f]{64}$/;

/** The content reference a row's `files` names as the plugin's web part, or null (no `files`, no `web`, or not a reference). */
export function webRefOf(files: unknown): string | null {
  if (!files || typeof files !== "object" || !Object.hasOwn(files, "web")) return null;
  const ref = (files as { web?: unknown }).web;
  return typeof ref === "string" && WEB_REF.test(ref) ? ref : null;
}

/** A web part's bytes are asked for by the frame's plugin (its row's name) and the reference its row names, nothing else. */
export interface BundleRequest { plugin: string; ref: string }
/**
 * The bytes are there but are not the web part the row names (a hash mismatch, over the cap, not UTF-8 text): a refusal, not an outage
 * (M7-09b-F, FU-6). A loader that meets it runs nothing for that row and never falls back to a source the server offers; any other
 * rejection only says the bundle could not be had.
 */
export class BundleRefusedError extends Error {
  constructor(message: string) { super(message); this.name = "BundleRefusedError"; }
}

/**
 * Whether `text` is, as UTF-8, exactly the content `ref` names. Every consumer of a `BundleFetcher` asks this of what it got, so a
 * fetcher that skipped its own check (or a fake) cannot put other bytes in front of a frame.
 */
export async function bundleMatches(text: string, ref: string): Promise<boolean> {
  if (typeof text !== "string" || !WEB_REF.test(ref)) return false;
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength > MAX_BUNDLE_BYTES) return false;
  try {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `sha256:${hex}` === ref;
  } catch {
    // An unavailable digest is a verification refusal. Callers must not fall back to unchecked source.
    return false;
  }
}

/** The bundle's text, checked against the reference. Rejects when it cannot be had; rejects with `BundleRefusedError` when it does not match. */
export type BundleFetcher = (request: BundleRequest) => Promise<string>;
