// Botling 3 wire protocol v1: the scope every contract command needs (protocol-v1.md §11.7, §4.3, §18.3) and what a
// remote front end (a paired phone or browser, a desktop window on another machine) may send at all.
//
// - Device scopes, given in a device's roster `Add` (default read + reply + approve, §4.4): `read` (every stream, and
//   the reads below as `req`), `reply` (chat.send / choose / answer / react / stop), `approve` (approval cards),
//   `manage` (bots, routines, settings, plugins).
// - `admin` (the roster, pairing, machines) and `machine` (anything that acts on this machine itself: its windows,
//   dialogs, Finder, local paths and files, installs, updates, machine-security settings) exist only for the desktop
//   window on its own server, over the local socket. They are never accepted from a remote session, whatever its scope.
// - `server` (M5-01, the call-in commands): only a valid server origin may send it, never a device or the local window.
// - `peer` (design P): what a primary asks a satellite. Only a peer session may send it (roles.ts `peerRefusal`), a peer
//   session sends nothing else, and no plugin may be granted one (`CommandTypeEnum` leaves them out).
// - `satellites.*` (design P, R04) are `admin`, and no plugin may be granted or send one either (`CommandTypeEnum` leaves
//   them out; `grantAllows` refuses them): only the user in this window adds satellites and their allowed folders.
//
// `Record<CommandType, …>` makes a new contract command a type error here until it is classified (as M1's
// COMMAND_ROUTES). The owner enforces the scope; the accepting server checks too (§11.7).
//
// The remote read allowlist (`REMOTE_READS`) is an addition to v1, whose §5.4 gives remote front ends no `req` row
// (M2 brief Q2): reads go as `req` only when listed; everything else a remote `req` names is refused.
import { z } from "zod";
import type { Command, CommandType, SettingsChange } from "../contract";

/** The scope a command needs: a device scope, or one only the local desktop window has. */
export const CommandScope = z.enum(["read", "reply", "approve", "manage", "admin", "machine", "server", "peer"]);
export type CommandScope = z.infer<typeof CommandScope>;

const read: CommandScope = "read";
const reply: CommandScope = "reply";
const approve: CommandScope = "approve";
const manage: CommandScope = "manage";
const admin: CommandScope = "admin";
const machine: CommandScope = "machine";
const peer: CommandScope = "peer";

/**
 * The scope of every contract command. `settings.set` is `manage` here; a machine-security key raises it to `machine`
 * (`commandScope`).
 */
export const COMMAND_SCOPES: Record<CommandType, CommandScope> = {
  // Reading a chat and its views.
  "chat.snapshot": read,
  "chat.open": read,
  "chat.meta": read,
  "chat.history": read,
  "chat.search": read,
  "tabs.list": read,
  "chat.htmlRender": read,
  "chat.htmlData": read,
  "task.output": read,
  "waits.view": read,
  "subagent.view": read,
  "agent.targets": read,
  "results.list": read,
  "routines.list": read,
  "component.detail": read,
  "waiting.list": read,
  "turn.await": read,
  "usage.view": read,
  "codex.models": read,
  "engine.models": read,
  "bot.settings": read,
  "plugins.list": read,
  "plugins.store": read,
  "plugins.panel": read,
  // N2: a kept slot result, only for the slot's own origin (session-commands `slotResult`: `slot.origin === deviceId`); a remote
  // front end may ask for it too (REMOTE_READS, M7-04c), so a page gets a big plugin result (the Note's read) back.
  "slot.result": read,
  "plugins.web": read,
  // Unread marks: reading a chat marks it read.
  "chat.read": read,
  "chat.shown": read,
  // A plugin web part's reports (kept in memory) and where its link goes.
  "plugins.loaded": read,
  "plugins.failed": read,
  "plugins.notice": read,
  "plugins.linkTarget": read,

  // Replying in a chat (§11.7: chat.send / choose / answer / react / stop), and stopping what runs.
  "chat.send": reply,
  "chat.badChart": reply,
  "chat.choose": reply,
  "chat.answer": reply,
  "chat.ignoreQuestion": reply,
  "chat.react": reply,
  "turn.stop": reply,
  "handoff.stop": reply,
  "rounds.stop": reply,
  "agent.message": reply,
  "waiting.ignore": reply,
  // The input box's attachments as data (a phone upload lands where 2.x attachments land, M2 step 12).
  "files.data": reply,
  "files.remove": reply,

  // Approval cards.
  "component.approve": approve,
  "plugins.approve": approve,
  "link.authorize": approve,

  // Bots, routines, settings, plugins (§11.7 `manage`).
  "bots.create": manage,
  "bots.remove": manage,
  "tabs.bind": manage,
  "settings.set": manage,
  "engineDefaults.applyAll": manage,
  "bot.configure": manage,
  "tickets.pane": manage,
  "bot.restart": manage,
  "heads.set": manage,
  "heads.answerWith": manage,
  "routines.change": manage,
  "agent.move": manage,
  "agent.stop": manage,
  "card.redo": manage,
  "subbot.close": manage,
  "subbot.discuss": manage,
  "subagent.settle": manage,
  "component.command": manage,
  "component.save": manage,
  "component.revert": manage,
  "storage.remove": manage,
  "plugins.enable": manage,
  "plugins.storeInstall": manage,
  "plugins.storeDismiss": manage,
  "plugins.revert": manage,
  "plugins.remove": manage,
  "plugins.setting": manage,
  // Local desktop window only until a non-persisting remote secret path exists (M6-06 F1).
  "plugins.secret": admin,
  // M5-16 (§11.7, C6, Q-C11): a plugin's own buttons and calls need `reply`; the owner's grant check does the limiting
  // (a device sends them only with `via`, within the plugin's grant at that hash). Every other plugin command stays `manage`.
  "plugins.command": reply,
  "plugins.linkCommand": reply,
  "plugins.tabCommand": reply,
  "plugins.call": reply,
  "plugins.approvalAsk": manage,
  "plugins.tileImages": manage,
  "plugin.grant": manage,

  // The roster and 2.x pairing (machines, skills, external MCP): only the desktop window on its own server (§4.3).
  "skills.view": admin,
  "skills.setBot": admin,
  "skills.common": admin,
  "skills.apply": admin,
  "externalMcp.view": admin,
  // What a bot may do without asking: only the user in this window reads or takes back an entry.
  "bot.alwaysAllowed": admin,
  "bot.alwaysAllowed.remove": admin,
  "externalMcp.setBot": admin,
  // SSH satellites (R04): the local window only; botlingd answers them (src/server/satellites).
  // The user's words for every bot on a machine: only this window reads or writes them.
  "machinePrompts.get": admin,
  "machinePrompts.set": admin,
  "satellites.list": admin,
  "satellites.add": admin,
  "satellites.rename": admin,
  "satellites.setFolders": admin,
  "satellites.remove": admin,
  "satellites.wake": admin,
  "satellites.aliases": admin,
  "satellites.setup": admin,
  "satellites.retry": admin,
  // R18: a preview's bytes from a satellite folder; the session also refuses these reqs from any non-local session.
  "satellites.content.read": admin,
  "satellites.content.cancel": admin,

  // This machine itself: local files and paths (bytes go by the content path, §9A, or fetch, §16), settings files,
  // diagnostics with paths, installs and updates, and the desktop app's main process (windows, dialogs, Finder).
  "project.files": machine,
  "project.preview": machine,
  "attachment.file": machine,
  "plugins.file": machine,
  "storage.list": machine,
  "storage.add": machine,
  "files.add": machine,
  "projects.add": machine,
  "worker.cwd": machine,
  "settings.get": machine,
  "doctor.view": machine,
  "doctor.run": machine,
  "doctor.updateClaude": machine,
  "agy.runtime.check": machine,
  "agy.runtime.install": machine,
  "boot.commit": machine,
  "card.image": machine,
  "files.pick": machine,
  "storage.pick": machine,
  "projects.pick": machine,
  "link.open": machine,
  "link.drag": machine,
  "result.open": machine,
  "storage.open": machine,
  "storage.drag": machine,
  "worker.file": machine,
  "card.page": machine,
  "chat.reloadPage": machine,
  "plugins.openLink": machine,
  "plugins.noteSnapshot": machine,
  "component.report": machine,
  "chat.feedback": machine,
  "doctor.copy": machine,
  "updates.check": machine,
  "updates.open": machine,
  "updates.restart": machine,
  "devInstall.view": machine,
  "devInstall.install": machine,
  "updates.stage": machine,

  // A primary's asks of a satellite, on a peer link only (design P).
  "peer.worker.start": peer,
  "peer.worker.send": peer,
  "peer.worker.cancel": peer,
  "peer.worker.status": peer,
  "peer.worker.approve": peer,
  "peer.content.read": peer,
};

/**
 * Machine-security settings (§11.7): permission bypass, engine paths, and the switches that point bots at Botling's own
 * source or publish results outside the machine. Changing one needs the desktop window of that machine.
 */
export const MACHINE_SETTINGS: ReadonlySet<SettingsChange["key"]> = new Set<SettingsChange["key"]>([
  "claudeBypassPermissions", "codexBypassPermissions", "agyBypassPermissions", "agyAcpPath", "developerMode", "developerProject", "resultPublishing",
  // Lets bots hand work to the user's other machines (design P): only this machine's own window turns it on.
  "experimentalSatellites",
  // Picks the folder the Gemini app connection (a loopback entry point for other apps on this Mac) writes to.
  "htmlMcpOutputDir",
]);

/** The scope this command needs (a machine-security `settings.set` needs `machine`). */
export function commandScope(cmd: Command): CommandScope {
  if (cmd.type === "settings.set" && MACHINE_SETTINGS.has(cmd.change.key)) return "machine";
  return COMMAND_SCOPES[cmd.type];
}

