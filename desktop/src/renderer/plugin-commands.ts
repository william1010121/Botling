// Plugin commands in the app page (plugin-platform.md §3.3, steps M4 and M6): the / menu and the menus are
// made from the core's one list (PluginsView `keybindings`, `slash`, `menus`), and a command the chat page
// asks for runs only when a key, the / menu or that menu offers it now. The chat page is one realm with the
// plugins' web parts, so this is no wall against them; it keeps it from running any other command.
import type { PluginsView } from "../contract";
import { chatLinkAddress, tabMatches } from "../browser-tab-menu";
import { legacyKey, type PluginKeybinding } from "../contract/shortcuts";
import latex from "../../builtin-plugins/ccb-latex/package.json";
import design from "../../builtin-plugins/botling.design/package.json";

/**
 * Without a plugins view (Botling Web: the phone is told nothing of plugins and runs none of them) the chat
 * page still has two first-party plugins, read from their own manifests: ccb-latex, whose web part Botling Web
 * bundles (its key runs there), and botling.design's /design. On the desktop the core's view has them.
 */
const STANDALONE: PluginsView = {
  plugins: [{
    name: latex.name, title: latex.displayName, version: latex.version, description: latex.description, enabled: true, failure: null, installedFrom: null, builtIn: true,
    permissions: latex.ccb.permissions, parts: ["web"], settings: [], panels: [], commands: latex.ccb.contributes.commands.map(({ id, title }) => ({ id, title, registered: false })),
  }],
  broken: [], host: { running: false, problem: null }, secretsProblem: null,
  keybindings: latex.ccb.contributes.commands.flatMap(({ id, title, key }) => { const combo = legacyKey(key); return combo ? [{ command: id, key: combo, plugin: latex.name, title }] : []; }),
  slash: design.ccb.contributes.slash.map((entry) => ({ ...entry, plugin: design.name })),
};
export type BottomPanel = NonNullable<PluginsView["bottomPanels"]>[number];

/** The bottom panel whose toggle command is `command`, or null. */
export function bottomPanelToggledBy(plugins: PluginsView | null | undefined, command: string): BottomPanel | null {
  return plugins?.bottomPanels?.find((panel) => panel.toggle === command) ?? null;
}

const viewOf = (plugins: PluginsView | null | undefined): PluginsView => plugins ?? STANDALONE;

/** Every plugin key, built-in plugins' first (the core lists them first). */
export function keybindingsOf(plugins: PluginsView | null | undefined): PluginKeybinding[] {
  return [...(viewOf(plugins).keybindings ?? [])];
}

/** A row of the / menu; `command` (a plugin's) runs when picked instead of going into the message. */
export interface SlashCommand { name: string; about: string; command?: string }
export type PluginMenu = NonNullable<PluginsView["menus"]>[number]["menu"];
export type CommandVia = "key" | "slash" | "menu";

/**
 * The / menu's commands: built-in plugins' first (/design), then the others' by plugin name; a name already taken reads "name (plugin)".
 * `reserved` are names the app's own rows (`appSlashCommands`) already use.
 */
export function slashMenu(plugins: PluginsView | null | undefined, reserved: readonly string[] = []): SlashCommand[] {
  const view = viewOf(plugins);
  const builtIn = new Set(view.plugins.filter((plugin) => plugin.builtIn).map((plugin) => plugin.name));
  const rank = (plugin: string) => (builtIn.has(plugin) ? 0 : 1);
  const contributed = [...(view.slash ?? [])].sort((a, b) => rank(a.plugin) - rank(b.plugin) || (a.plugin < b.plugin ? -1 : a.plugin > b.plugin ? 1 : 0));
  const out: SlashCommand[] = [];
  const taken = new Set<string>(reserved.map((name) => name.toLowerCase()));
  for (const entry of contributed) {
    const name = taken.has(entry.name.toLowerCase()) ? `${entry.name} (${entry.plugin})` : entry.name;
    taken.add(name.toLowerCase());
    out.push({ name, about: entry.about, ...(entry.command ? { command: entry.command } : {}) });
  }
  return out;
}

export type MenuRow = NonNullable<PluginsView["menus"]>[number];
export type MenuItem = { command: string; title: string; icon?: string; quick?: boolean; alt?: string; hint?: string };

/** One menu row as the menu draws it: the words a plugin gave for the page's language (`locales`) replace its own. */
export function menuRow(item: MenuRow, lang?: string | null): MenuItem {
  const said = (lang ? item.locales?.[lang] : undefined) ?? {};
  const [title, alt, hint] = [said.title ?? item.title, said.alt ?? item.alt, said.hint ?? item.hint];
  return { command: item.command, title, ...(item.icon ? { icon: item.icon } : {}), ...(item.quick ? { quick: true } : {}), ...(alt ? { alt } : {}), ...(hint ? { hint } : {}) };
}

/** The commands plugins put in one of the app's menus, in order. */
export function menuItems(plugins: PluginsView | null | undefined, menu: PluginMenu, lang?: string | null): MenuItem[] {
  return (plugins?.menus ?? []).filter((item) => item.menu === menu).map((item) => menuRow(item, lang));
}

/**
 * The address plugins' toolbar buttons see for a tab: the file: URL of the local PDF it shows when its own address is another
 * one (Botling 3's `botling-content://file/…`, BrowserTabInfo `fileUrl`), else its URL. A click sends this as the tab's URL.
 */
export function browserTabAddress(tab: { url: string; fileUrl?: string } | null | undefined): string | null {
  return tab ? tab.fileUrl ?? tab.url : null;
}

/** The plugins' buttons for the browser pane's toolbar (menu "browser/tab") on a tab at `url`: those whose `when` matches it. */
export function browserTabActions(plugins: PluginsView | null | undefined, url: string | null | undefined, lang?: string | null): { command: string; title: string; icon?: string }[] {
  if (!url) return [];
  return (plugins?.menus ?? []).filter((item) => item.menu === "browser/tab" && tabMatches(item.when, url)).slice(0, 4).map((item) => {
    const title = ((lang ? item.locales?.[lang]?.title : undefined) ?? item.title).slice(0, 200);
    return { command: item.command, title, ...(item.icon ? { icon: item.icon } : {}) };
  });
}

/**
 * The plugins' buttons beside links in a chat message (menu "chat/link"), with their `when` (the chat page matches each link
 * itself, Web/src/link-menu.ts; the core checks a click again). Empty when no plugin contributes one: no button shows.
 */
export function chatLinkMenu(plugins: PluginsView | null | undefined, lang?: string | null): { command: string; title: string; icon?: string; when?: { scheme?: string; ext?: string[]; host?: string } }[] {
  return (plugins?.menus ?? []).filter((item) => item.menu === "chat/link").slice(0, 20).map((item) => {
    const title = ((lang ? item.locales?.[lang]?.title : undefined) ?? item.title).slice(0, 200);
    return { command: item.command, title, ...(item.icon ? { icon: item.icon } : {}), ...(item.when ? { when: item.when } : {}) };
  });
}

/** Whether a `chat/link` entry with command `id` is offered now for the link `url` (as the chat page shows it). */
export function chatLinkOffered(plugins: PluginsView | null | undefined, id: string, url: string): boolean {
  const address = chatLinkAddress(attachmentRefURL(url) ?? url);
  return address !== null && (plugins?.menus ?? []).some((item) => item.menu === "chat/link" && item.command === id && tabMatches(item.when, address));
}

/** The file: URL a chat attachment link (the chat origin's) names, read from the link itself; null for any other. */
function attachmentRefURL(url: string): string | null {
  const prefix = "botling-chat://chat/attachment/";
  if (!url.startsWith(prefix)) return null;
  const ref = url.slice(prefix.length).split(/[?#]/)[0]!.split("/")[1];
  if (!ref) return null;
  try {
    const binary = atob(ref.replaceAll("-", "+").replaceAll("_", "/"));
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
    return text.startsWith("file:") ? text : null;
  } catch {
    return null;
  }
}

/** Whether `id` is offered `via` a key, the / menu or `menu` now (what the chat page may ask the app page to run). */
export function offered(plugins: PluginsView | null | undefined, id: string, via: CommandVia, menu?: PluginMenu): boolean {
  if (via === "key") return keybindingsOf(plugins).some((binding) => binding.command === id);
  if (via === "slash") return (viewOf(plugins).slash ?? []).some((entry) => entry.command === id);
  return !!menu && (plugins?.menus ?? []).some((item) => item.menu === menu && item.command === id);
}

/**
 * Whether `id` runs in the plugin host: its program part registered it, or its plugin has no web part in the
 * chat page that could have. Otherwise the chat page runs it (a web part's `commands.register`).
 */
export function runsInHost(plugins: PluginsView | null | undefined, id: string): boolean {
  const plugin = viewOf(plugins).plugins.find((candidate) => id.startsWith(`${candidate.name}.`));
  return !plugin || !plugin.parts.includes("web") || plugin.commands.some((command) => command.id === id && command.registered);
}

/** Where a plugin command runs when a key, the / menu or a menu asks: a bottom panel's toggle is the page's own, else the host or the chat page. */
export function commandRoute(plugins: PluginsView | null | undefined, id: string): "bottomPanel" | "host" | "chat" {
  if (bottomPanelToggledBy(plugins, id)) return "bottomPanel";
  return runsInHost(plugins, id) ? "host" : "chat";
}
