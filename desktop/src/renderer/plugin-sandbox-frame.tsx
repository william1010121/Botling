// The one sandboxed frame every plugin view uses (Plugins.tsx: panel, main tab, settings slot, bottom panel), and the
// relay that tells a frame the state of its plugin's program part (`ccb.host.onStatus`).
import type { CSSProperties, RefObject } from "react";
import type { PluginView } from "../contract";
import { frameEvent, type FrameEvent } from "../../../Web/src/frame-protocol";

/**
 * The frame's `sandbox` attribute. This is a permission boundary: scripts may run, and nothing else (no `allow-same-origin`,
 * so the page has an opaque origin and cannot reach the app's storage or cookies; no forms, popups or top navigation).
 */
export const PLUGIN_SANDBOX = "allow-scripts";

/** What differs between the four call sites: the class name, the page's address, the title, and (a slot) the height. */
export interface PluginSandboxFrameProps {
  frameRef: RefObject<HTMLIFrameElement | null>;
  className: string;
  url: string | null;
  title: string;
  style?: CSSProperties;
}

/** The frame itself; nothing until the plugin's page has an address (the caller keeps it mounted, so it is never rebuilt). */
export function PluginSandboxFrame({ frameRef, className, url, title, style }: PluginSandboxFrameProps) {
  if (!url) return null;
  return <iframe ref={frameRef} className={className} sandbox={PLUGIN_SANDBOX} referrerPolicy="no-referrer" src={url} title={title} style={style} />;
}

/**
 * Tells a frame the state of its plugin's program part, once per change. Call the returned function with every plugin list the
 * core sends (`plugins.updated`); the first list is told too. Only the named plugin's own state counts (a plugin the list
 * does not have, or an older core that gave none, is `none`), and `post` is the one frame of that plugin.
 */
export function hostStatusRelay(plugin: string, post: (message: FrameEvent) => void): (plugins: readonly Pick<PluginView, "name" | "hostState">[]) => void {
  let last: string | undefined;
  return (plugins) => {
    const state = plugins.find((each) => each.name === plugin)?.hostState ?? "none";
    if (state === last) return;
    last = state;
    post(frameEvent("hostStatus", state));
  };
}
