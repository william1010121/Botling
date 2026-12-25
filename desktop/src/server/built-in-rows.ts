// Whether the plugin rows of the last run are good enough to hold their first sync until after the window's first view.
// botlingd.ts loads this only when that work is held (startup-imports).
import { folderHash } from "../core/plugins/catalog";
import { mayRunPluginServerPart } from "./botlingd-config";
import type { ContentInput } from "./botlingd-start-context";

/**
 * Whether the last run's rows let every shipped built-in's program part run. No on a first start and on the first start
 * after an app update: until the first sync, `botling.board` and the others are held back, so that start does not hold it.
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
