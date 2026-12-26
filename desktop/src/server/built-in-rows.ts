// What has to be written before the sessions listen so that the plugin rows' first sync can be held until after the
// window's first view. botlingd.ts loads this only when that work is held (startup-imports).
import { join } from "node:path";
import { errorText } from "../core/error-text";
import { folderHash } from "../core/plugins/catalog";
import { mayRunPluginServerPart } from "./botlingd-config";
import type { ContentInput } from "./botlingd-start-context";
import { ownTableStream } from "./replica";
import { PluginHashCache, reconcilePluginRows, TRUST_MIGRATION_KEY } from "./replica/plugin-rows";

/**
 * Whether the last run's rows let every shipped built-in's program part run. No on a first start and on the first start
 * after an app update: until their rows are written, `botling.board` and the others are held back, and the rows' web
 * bundles are the last build's.
 */
export function builtInRowsCurrent(s: ContentInput): boolean {
  const reader = () => s.hub.reader();
  return s.core.plugins.registry.plugins.every((plugin) => {
    if (!plugin.builtIn) return true;
    try {
      return mayRunPluginServerPart(reader, `srv:${s.serverId}`, plugin.manifest.name, folderHash(plugin.folder));
    } catch {
      return false;
    }
  });
}

/**
 * Whether a full sync has ever written this data folder's rows (the trust pass it records). Not: a first start, or a
 * folder from before the trust model, whose own plugins stay held back until a full sync. An unreadable answer is no.
 */
export function rowsSyncedBefore(s: ContentInput): boolean {
  try {
    return s.hub.reader().prepare("SELECT 1 FROM meta WHERE key = ?").get(TRUST_MIGRATION_KEY) !== undefined;
  } catch {
    return false;
  }
}

/**
 * Writes the shipped built-ins' rows only (their hash, grant and web bundle), for the first start after an app update:
 * a few small folders, against every installed plugin in the full sync, which follows after the first view. Rows of
 * other plugins are not touched (`partial`), so they are as on any other start until then. A failure is logged, not
 * thrown: the built-ins stay held back (nothing is allowed by it) until the full sync.
 */
export async function syncBuiltInRows(s: ContentInput): Promise<void> {
  try {
    // No pruning: the other plugins' rows still name their bundles. A cache of its own, so the full sync's first read
    // sees every bundle as new and prunes the old ones.
    const cache = new PluginHashCache({ bundlesDir: join(s.paths.dataDir, "plugin-bundles"), prune: false });
    const installed = cache.read(s.core.plugins.registry.plugins.filter((plugin) => plugin.builtIn), s.log);
    await s.runtime.scope.submit((tx) => {
      let touched = false;
      reconcilePluginRows(tx, ownTableStream(tx), installed, Date.now(), { log: s.log, partial: true, onWritten: () => { touched = true; } });
      if (touched) {
        s.runtime.scope.afterCommit(() => s.core.pluginGrantsChanged());
        s.runtime.scope.afterCommit(() => s.feeds.notify(s.feeds.ownStream));
      }
    });
  } catch (error) {
    s.log(`built-in plugin rows: ${errorText(error)}`);
  }
}
