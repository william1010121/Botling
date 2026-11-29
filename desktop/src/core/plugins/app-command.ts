// The app handles flags declared by shipped plugins before the registry starts. A pushed copy can
// replace that same command and guide only after the registry's built-in override checks pass.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { insidePlugin } from "./contributions";
import type { PushedCopies } from "./overrides";
import { isRegularFile } from "./types";

interface Found { name: string; id: string; folder: string; script: string; docs: string | null }

function commandIn(folder: string, flag: string): Found | null {
  try {
    const manifest = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as { name?: unknown; ccb?: { contributes?: { agentCommands?: { id?: unknown; flag?: unknown; script?: unknown; docs?: unknown }[] } } };
    if (typeof manifest.name !== "string") return null;
    for (const command of manifest.ccb?.contributes?.agentCommands ?? []) {
      if (command.flag === flag && typeof command.id === "string" && typeof command.script === "string" &&
          insidePlugin(command.script) && regularPluginFile(folder, command.script)) {
        const docs = typeof command.docs === "string" && insidePlugin(command.docs) ? join(folder, command.docs) : null;
        return { name: manifest.name, id: command.id, folder, script: join(folder, command.script), docs };
      }
    }
  } catch { /* not a readable command */ }
  return null;
}

function regularPluginFile(folder: string, file: string): boolean {
  try {
    const path = join(folder, file);
    const inside = relative(realpathSync.native(folder), realpathSync.native(path));
    return inside.length > 0 && !isAbsolute(inside) && inside.split(sep)[0] !== ".." && isRegularFile(path);
  } catch { return false; }
}

/**
 * Whether the plugin folder `folder` declares agent command `id` under `flag` and holds its script as a regular file. Fails closed
 * (an unreadable or odd package.json, a script outside the folder or missing: false). Pass a verified copy, not the library folder.
 */
export function shipsCommand(folder: string, id: string, flag: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as { ccb?: { contributes?: { agentCommands?: unknown } } };
    const commands = manifest.ccb?.contributes?.agentCommands;
    return Array.isArray(commands) && commands.some((command: { id?: unknown; flag?: unknown; script?: unknown } | null) =>
      !!command && command.id === id && command.flag === flag && typeof command.script === "string" && insidePlugin(command.script) && isRegularFile(join(folder, command.script)));
  } catch { return false; }
}

function activeCommand(shipped: Found, flag: string, overrides?: PushedCopies | null): Found {
  const pushed = overrides?.find(shipped.name, shipped.folder);
  const command = pushed && commandIn(pushed.folder, flag);
  if (command && command.id === shipped.id &&
      (!shipped.docs || (command.docs && regularPluginFile(command.folder, relative(command.folder, command.docs))))) return command;
  return shipped;
}

/** Resolves an existing shipped flag to an app command; the library cannot supply flags. */
export function appCommandScript(builtIns: string, flag: string, overrides?: PushedCopies | null): string | null {
  let folders: string[];
  try { folders = readdirSync(builtIns).filter((entry) => !entry.startsWith(".")).sort(); } catch { return null; }
  for (const name of folders) {
    const shipped = commandIn(join(builtIns, name), flag);
    if (shipped?.name === name) return activeCommand(shipped, flag, overrides).script;
  }
  return null;
}

/** The folder of the shipped or validated pushed command. */
export function appCommandFolder(shippedFolder: string, plugin: string, flag: string, overrides?: PushedCopies | null): string {
  const shipped = commandIn(shippedFolder, flag);
  return shipped?.name === plugin ? activeCommand(shipped, flag, overrides).folder : shippedFolder;
}

/**
 * Points the symlink `link` at `target` (replacing it in one rename when it points elsewhere) and gives the path bots are told:
 * `link`, or `target` itself when no link can be made there.
 */
export function guideLink(link: string, target: string): string {
  try {
    if (readlinkSync(link) === target) return link;
  } catch { /* none yet, or not a link */ }
  try {
    mkdirSync(dirname(link), { recursive: true });
    const next = `${link}.${process.pid}.next`;
    rmSync(next, { force: true });
    symlinkSync(target, next, "dir");
    // A folder (not a link) in the way is left alone: bots are told the target instead.
    if (existsSync(link) && !lstatSync(link).isSymbolicLink()) { rmSync(next, { force: true }); return target; }
    // Windows renames nothing onto an existing link: the old one goes first (not atomic there).
    if (process.platform === "win32") { try { unlinkSync(link); } catch { /* none */ } }
    renameSync(next, link);
    return link;
  } catch {
    return target;
  }
}

/** The guide goes through a stable link to the folder of the command that runs. */
export function commandGuidePath(command: { plugin: string; folder: string; flag: string; docs: string }, guides: string, overrides?: PushedCopies | null): string {
  const shipped = commandIn(command.folder, command.flag);
  const active = shipped?.name === command.plugin ? activeCommand(shipped, command.flag, overrides) : null;
  const target = active?.folder ?? command.folder;
  const docs = active?.docs ?? command.docs;
  return join(guideLink(join(guides, command.plugin), target), relative(target, docs));
}
