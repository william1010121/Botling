// The one place `Web/host/src` takes the plugin event names and the shapes shared with the core from. They are
// written once, in desktop/src/contract/plugin-events.ts (the core may not import `Web/`, so the shared file lives on its side);
// the host bundle (esbuild) follows this relative import like any other.
export { PLUGIN_EVENTS, type PluginEvent } from "../../../desktop/src/contract/plugin-events";
export type { BotInfo, EngineCli, NoteCardState, NoteComponent, SessionBot } from "../../../desktop/src/contract/plugin-events";
