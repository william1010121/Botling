// A plugin's web part from the row, for the frames (M7-09b). The 2.x window's frames take a plugin's code from `plugins.web` (the chat
// frame's specs) and `plugins.panel` (a panel's `source`). When the plugin's row in the attached server's own table names its web
// bundle (`files.web`, M7-09a), the adapter answers with the bytes of that reference instead: the same bytes the kernel's row loader
// runs (renderer/shell/row-loader.ts), hash-checked. A row with no reference, a bundle that cannot be had, or an adapter with no
// fetcher leaves the server's own answer as it was (`plugins.web` stays the fallback). Bytes that are NOT the row's reference (a hash
// mismatch) are refused instead (M7-09b-F, FU-6): `plugins.web` carries no entry for that plugin and `plugins.panel` is refused; the
// server's source is never offered in place of bytes that did not verify.
//
// The plugin whose bundle is asked for is the one the frame's own spec (or panel command) names, checked as a plugin name; its row is
// read at that moment. Pure TypeScript: no Electron, no Node built-ins.
import { z } from "zod";
import { guard } from "../contract/guard";
import { ignore } from "../core/error-text";
import { PluginRow } from "../protocol/table-rows";
import { BundleRefusedError, bundleMatches, webRefOf, type BundleFetcher } from "../contract/bundle-ref";

const PLUGIN_NAME = /^[a-z0-9][a-z0-9._-]{0,213}$/;
const isSource = guard(z.string().min(1));
const isPluginName = guard(z.string().regex(PLUGIN_NAME));

/** What a row says about a plugin's web part: the code it is and the reference, or null (no such row, no reference). */
export function rowWeb(rows: ReadonlyMap<string, unknown> | undefined, name: string): { ref: string; key: string } | null {
  if (!rows || typeof name !== "string" || !PLUGIN_NAME.test(name)) return null;
  const parsed = PluginRow.safeParse(rows.get(`plugin:${name}`));
  if (!parsed.success) return null;
  const ref = webRefOf(parsed.data.files);
  return ref ? { ref, key: `${parsed.data.codeHash}|${ref}` } : null;
}

export interface BySource {
  fetch: BundleFetcher | undefined;
  /** The attached server's own rows as they are now (read again after each fetch: a row may move while its bundle is read). */
  rows: () => ReadonlyMap<string, unknown> | undefined;
  /** One clean line when a bundle was not had (the server's source is used then). */
  log: (line: string) => void;
}

/** What a row's reference gave: the bundle, or a refusal of the bytes (with the row's key either way). */
export type ByRef = { source: string; key: string } | { refused: string; key: string };

/**
 * The bundle of plugin `name` by its row's reference, and the row's key (code hash and reference); `{ refused }` when the bytes are not
 * the ones the row names (never the server's source then); null when the server's source stays (no row, no reference, not had).
 */
// A row that moves while its bundle is read is read again (L-008): a slower fetch of the old bundle never answers for the new row.
const MOVES_FOLLOWED = 3;

export async function sourceByRef(by: BySource, name: string): Promise<ByRef | null> {
  if (!by.fetch) return null;
  const shown = JSON.stringify(name.slice(0, 80));
  for (let tries = 0; tries < MOVES_FOLLOWED; tries++) {
    const web = rowWeb(by.rows(), name);
    if (!web) return null;
    let outcome: { source: string } | { refused: string };
    try {
      const source = await by.fetch({ plugin: name, ref: web.ref });
      outcome = await bundleMatches(source, web.ref) ? { source } : { refused: "the bytes are not the web part its row names" };
    } catch (error) {
      const why = String((error as Error)?.message ?? error).slice(0, 120);
      if (!(error instanceof BundleRefusedError)) {
        by.log(`the web part of ${shown} was not read by its reference; the server's source is used: ${JSON.stringify(why)}`);
        return null;
      }
      outcome = { refused: why };
    }
    if (rowWeb(by.rows(), name)?.key !== web.key) continue;
    if ("refused" in outcome) {
      by.log(`the web part of ${shown} was refused, nothing is served for it: ${JSON.stringify(outcome.refused)}`);
      return { refused: outcome.refused, key: web.key };
    }
    return { source: outcome.source, key: web.key };
  }
  by.log(`the row of ${shown} kept moving while its web part was read; the server's source is used`);
  return null;
}

/**
 * The `plugins.web` answer with each entry's `source` from its row's bundle where the row names one; `served` gets the key of each (also
 * of a refused one, so the window is told when its row moves on). An entry whose bytes were refused is left out.
 */
export async function specsByRef(answer: unknown, by: BySource, served: Map<string, string>): Promise<unknown> {
  const specs = (answer as { specs?: unknown } | null)?.specs;
  if (!Array.isArray(specs)) return answer;
  const next = await Promise.all(specs.map(async (spec: unknown) => {
    const name = (spec as { name?: unknown } | null)?.name;
    if (typeof name !== "string") return spec;
    const found = await sourceByRef(by, name);
    if (!found) return spec;
    served.set(name, found.key);
    if ("refused" in found) return undefined;
    return { ...(spec as object), source: found.source };
  }));
  return { ...(answer as object), specs: next.filter((spec) => spec !== undefined) };
}

/**
 * A `byRef` `plugins.web` answer made whole: each entry that names a `sourceRef` and carries no source gets the text of that
 * content key, from `held` or read by the fetcher (the bytes of the hash or nothing). `held` is left holding the keys of this
 * answer only. `missing` names the keys that could not be had here (the caller asks the server for those).
 */
export async function fillSources(
  answer: unknown, fetch: BundleFetcher | undefined, held: Map<string, string>,
): Promise<{ answer: unknown; missing: string[] }> {
  const specs = (answer as { specs?: unknown } | null)?.specs;
  if (!Array.isArray(specs)) return { answer, missing: [] };
  const texts = new Map<string, string>();
  const missing: string[] = [];
  const whole = await Promise.all(specs.map(async (spec: unknown) => {
    const { sourceRef: ref, ...rest } = (spec ?? {}) as { sourceRef?: unknown; name?: unknown; source?: unknown };
    if (typeof ref !== "string") return spec;
    let text = isSource(rest.source) ? rest.source : held.get(ref);
    if (text === undefined && fetch && isPluginName(rest.name)) {
      try {
        const read = await fetch({ plugin: rest.name, ref });
        if (await bundleMatches(read, ref)) text = read;
      } catch (error) { ignore("web-by-ref: not had here, the server's copy is asked for", error); }
    }
    // An empty web part is its own key: nothing to ask for.
    if (text === undefined && await bundleMatches("", ref)) text = "";
    if (text === undefined) { missing.push(ref); return spec; }
    // Only bytes that are the key's are held under it (a source the server sent is used as before, hashed before it is kept).
    if (held.get(ref) === text || await bundleMatches(text, ref)) texts.set(ref, text);
    return { ...rest, source: text };
  }));
  held.clear();
  for (const [ref, text] of texts) held.set(ref, text);
  return { answer: { ...(answer as object), specs: whole }, missing };
}

/** The `plugins.panel` answer with its `source` from the row's bundle where the row names one. Throws `BundleRefusedError` when the bytes were refused. */
export async function panelByRef(answer: unknown, by: BySource, name: string, served: Map<string, string>): Promise<unknown> {
  if (!answer || typeof answer !== "object" || typeof (answer as { source?: unknown }).source !== "string") return answer;
  const found = await sourceByRef(by, name);
  if (!found) return answer;
  served.set(name, found.key);
  if ("refused" in found) throw new BundleRefusedError(found.refused);
  return { ...(answer as object), source: found.source };
}
