// Running a plugin's command: from a button, key or menu (`command`), the browser pane's toolbar (`tabCommand`) and a link in a
// chat message (`linkCommand`). Moved out of `Plugins` in index.ts unchanged; `Plugins` keeps a one-line delegate for each, which
// calls the function here with itself as `this` (as host-events.ts). This file imports nothing from index.ts.
import { fileURLToPath } from "node:url";
import { ContractError } from "../../contract";
import { chatLinkAddress, tabMatches } from "../../browser-tab-menu";
import { ofKind, type Contribution } from "./contributions";
import type { PluginHostClient } from "./host-client";
import type { PluginRegistry } from "./registry";
import { isRegularFile, type LineContentRef, type PluginsOptions } from "./types";

/** What these functions use of `Plugins` through `this` (the class has them; its members are not `private` for that). */
export interface CommandRunHost {
  readonly options: PluginsOptions;
  readonly registry: PluginRegistry;
  readonly host: PluginHostClient;
  readonly hosts: ReadonlyMap<string, PluginHostClient>;
  commandHost(id: string): PluginHostClient | null;
  contributions(): Contribution[];
  startPending(urgent?: boolean): Promise<void> | null;
}

export function commandHost(this: CommandRunHost, id: string): PluginHostClient | null {
  // The longest plugin name the id starts with owns it, built-ins included (M5-18b review: a plugin named "botling"
  // must not take "botling.terminal.…" from the built-in in the shared host).
  let owner = "";
  for (const plugin of this.registry.plugins) {
    const name = plugin.manifest.name;
    if (name.length > owner.length && id.startsWith(`${name}.`)) owner = name;
  }
  const client = owner && this.options.separateHosts && !this.registry.plugin(owner)?.builtIn ? this.hosts.get(owner) : this.host;
  return client?.running && client.commands.includes(id) ? client : null;
}

/**
 * A command a program part registered (`Workspace.runCommand`); a failure is said in the main bot's
 * chat too. A frame runs only its own plugin's commands; the chat page only those of plugins whose web
 * part runs there (the page is one realm, so a web part could name any of those). The app page's own
 * buttons, keys, / menu and menus (no `from`) run any; `args` are what a menu passes (its bot, its message).
 */
export async function command(this: CommandRunHost, id: string, from?: "frame" | "chat", name?: string, args: string[] = []): Promise<unknown> {
  // Before the checks, which are then made on what is there now.
  const held = this.startPending(true);
  if (held) await held;
  if (from === "frame" && !(name && id.startsWith(`${name}.`))) throw new ContractError("forbidden", `A frame of "${name ?? "?"}" may not run "${id}".`);
  if (from === "chat" && !this.registry.plugins.some((plugin) => plugin.enabled && !plugin.failure && plugin.manifest.ccb?.web && id.startsWith(`${plugin.manifest.name}.`))) {
    throw new ContractError("forbidden", `The chat page may not run "${id}" (no web part of its plugin runs there).`);
  }
  const host = this.commandHost(id);
  if (!host) throw new ContractError("not_found", `No command "${id}".`);
  try {
    return await host.command(id, args);
  } catch (error) {
    this.options.world.notice(`Command "${id}" failed: ${(error as Error).message}`);
    throw new ContractError("conflict", (error as Error).message);
  }
}

/**
 * A plugin's button in the browser pane's toolbar (menu "browser/tab") was clicked: its command runs in the program part with one
 * argument, `{ botId, tabId, url, path }` (`botId` as plugins name bots, "main" for the main bot; `path`: the local file a file: URL
 * names, else null). Only a command offered there, on a tab its `when` matches.
 */
export async function tabCommand(this: CommandRunHost, id: string, tab: { botId: string; tabId: string; url: string }): Promise<unknown> {
  const held = this.startPending(true);
  if (held) await held;
  const offered = ofKind(this.contributions(), "menu").some((entry) => entry.menu === "browser/tab" && entry.command === id && entry.plugin
    && id.startsWith(`${entry.plugin}.`) && tabMatches(entry.when, tab.url));
  if (!offered) throw new ContractError("forbidden", `"${id}" is not offered for this browser tab.`);
  const host = this.commandHost(id);
  if (!host) throw new ContractError("not_found", `No command "${id}".`);
  let path: string | null = null;
  try { if (new URL(tab.url).protocol === "file:") path = fileURLToPath(tab.url); } catch { /* not a local file */ }
  const botId = this.options.world.botId?.("main") === tab.botId ? "main" : tab.botId;
  try {
    return await host.command(id, [{ botId, tabId: tab.tabId, url: tab.url, path }]);
  } catch (error) {
    this.options.world.notice(`Command "${id}" failed: ${(error as Error).message}`);
    throw new ContractError("conflict", (error as Error).message);
  }
}

/**
 * A plugin's button beside a link in a chat message (menu "chat/link"): runs its command with `{ botId, messageId, url, path }`
 * and nothing more. Only an entry of that plugin whose `when` matches the link; the core (server.ts) has checked the link is in
 * that message. `path`: the local file, for a file: URL or an absolute path (undefined for a web link).
 */
export async function linkCommand(this: CommandRunHost, id: string, link: { botId: string; messageId: string; url: string }): Promise<unknown> {
  const held = this.startPending(true);
  if (held) await held;
  const address = chatLinkAddress(link.url);
  const offered = address !== null && ofKind(this.contributions(), "menu").some((entry) => entry.menu === "chat/link" && entry.command === id
    && id.startsWith(`${entry.plugin}.`) && tabMatches(entry.when, address));
  if (!offered) throw new ContractError("forbidden", `"${id}" is not offered for this link.`);
  const host = this.commandHost(id);
  if (!host) throw new ContractError("not_found", `No command "${id}".`);
  let path: string | undefined;
  try { if (address && new URL(address).protocol === "file:") path = fileURLToPath(address); } catch { /* not a local file */ }
  // Botling 3 (M5-09, §9A.8): `path` only when the file is on this machine; otherwise the line's content reference, which the
  // plugin reads with `content.read`. A lookup that fails gives no reference (never a made-up path or a skipped check).
  let content: LineContentRef | undefined;
  if (path && this.options.world.lineContent && !isRegularFile(path) && address) {
    try { content = this.options.world.lineContent(link.botId, link.messageId, address) ?? undefined; } catch { content = undefined; }
    if (content) path = undefined;
  }
  const botId = this.options.world.botId?.("main") === link.botId ? "main" : link.botId;
  try {
    return await host.command(id, [{ botId, messageId: link.messageId, url: link.url, ...(path ? { path } : {}), ...(content ? { content } : {}) }]);
  } catch (error) {
    this.options.world.notice(`Command "${id}" failed: ${(error as Error).message}`);
    throw new ContractError("conflict", (error as Error).message);
  }
}
