// Every contract command, and how Botling 3's server takes it (M1 brief §3, step 6):
// - intent: the core set. Its intent handler (handlers.ts) runs inside the command's transaction: the intent entries,
//   effect rows, `cmd.applied` and the receipt commit together; the engine is asked only after the commit (effects).
// - legacy: "legacy apply" (legacy.ts). The core's own handler runs first; then one transaction stores the events it
//   emitted and the receipt. A crash between the two loses the receipt, so the sender's re-send runs the handler
//   again unless opted into `replay: "reserveSlot"`. `risk` describes the unprotected handler.
// - read: changes nothing the server keeps; answered by the engine directly, never through a slot.
// - app: handled by the desktop app's main process (windows, dialogs, Finder, updates); never reaches the server.
// - peer: asked only as a `req` on a peer link, by a primary of a satellite (design P); never through a slot.
// `Record<CommandType, …>` makes a new contract command a type error here until it is classified.
import type { CommandType } from "../../contract";

export type RerunRisk = "none" | "low" | "medium" | "high";

export type CommandRoute =
  | { kind: "intent" }
  | { kind: "legacy"; why: string; risk: RerunRisk; rerun: string; replay?: "reserveSlot" }
  | { kind: "read" }
  | { kind: "app" }
  | { kind: "peer" };

const intent: CommandRoute = { kind: "intent" };
const read: CommandRoute = { kind: "read" };
const app: CommandRoute = { kind: "app" };
const peer: CommandRoute = { kind: "peer" };
const legacy = (why: string, risk: RerunRisk, rerun: string): CommandRoute => ({ kind: "legacy", why, risk, rerun });

/** Opt a legacy handler into durable admission before running its external effects. */
const reserveSlot = (why: string, risk: RerunRisk, rerun: string): CommandRoute => ({
  kind: "legacy", why, risk, rerun, replay: "reserveSlot",
});

const ASYNC = "its handler is asynchronous (it waits on a process, the network or plugin code), so it cannot run inside the writer's synchronous transaction";
const OUTSIDE = "its state lives outside the chat log (settings files, plugin folders, machines and pairing files), which the core keeps; nothing reads it from server.db in M1";
const SAME = "a second run sets the same value again";

export const COMMAND_ROUTES: Record<CommandType, CommandRoute> = {
  // The core set (intent handlers).
  "chat.send": intent,
  "chat.choose": intent,
  "chat.answer": intent,
  "chat.ignoreQuestion": intent,
  "chat.react": intent,
  "turn.stop": intent,
  "component.approve": intent,
  "bots.create": intent,
  "bots.remove": intent,
  "settings.set": intent,
  "plugin.grant": intent,

  // Reads.
  "project.files": read,
  "project.preview": read,
  "chat.snapshot": read,
  "devInstall.view": read,
  "machinePrompts.get": read,
  "chat.open": read,
  "chat.meta": read,
  "worker.cwd": read,
  "doctor.run": read,
  "chat.history": read,
  "chat.search": read,
  "chat.htmlRender": read,
  "chat.htmlData": read,
  "tabs.list": read,
  "task.output": read,
  "waits.view": read,
  "attachment.file": read,
  "subagent.view": read,
  "agent.targets": read,
  "results.list": read,
  "storage.list": read,
  "plugins.list": read,
  "plugins.store": read,
  "plugins.panel": read,
  "plugins.web": read,
  "plugins.file": read,
  "settings.get": read,
  "agy.runtime.check": read,
  "bot.settings": read,
  "bot.alwaysAllowed": read,
  "skills.view": read,
  "externalMcp.view": read,
  "doctor.view": read,
  "usage.view": read,
  "codex.models": read,
  "engine.models": read,
  "routines.list": read,
  "component.detail": read,
  "waiting.list": read,
  "turn.await": read,
  "card.image": read,
  // N2: answered by the session itself from slot_results (session-core `slotResult`), never by the engine.
  "slot.result": read,

  // The desktop app's main process.
  "files.pick": app,
  "storage.pick": app,
  "projects.pick": app,
  "link.open": app,
  "link.drag": app,
  "result.open": app,
  "storage.open": app,
  "storage.drag": app,
  "worker.file": app,
  "card.page": app,
  "chat.reloadPage": app,
  "plugins.openLink": app,
  "doctor.copy": app,
  "updates.check": app,
  "updates.open": app,
  "updates.restart": app,
  "updates.stage": app,

  // Legacy apply.
  "boot.commit": legacy("the 2.x update handshake (the boot receipt), part of the core's start", "none", "activating again does nothing"),
  "plugins.enable": legacy(OUTSIDE, "none", SAME),
  "plugins.storeInstall": legacy(ASYNC, "low", "installs the same plugin version again"),
  "plugins.storeDismiss": legacy(OUTSIDE, "none", SAME),
  "plugins.revert": reserveSlot("Maintainer's git work on the plugin folder; " + OUTSIDE, "medium", "swaps the installed and previous versions again, or is refused"),
  "plugins.remove": legacy(OUTSIDE, "low", "refused: the plugin is already gone"),
  "plugins.setting": legacy(OUTSIDE, "none", SAME),
  "plugins.secret": legacy(OUTSIDE, "none", SAME),
  "plugins.command": reserveSlot(ASYNC, "high", "the plugin's command runs twice"),
  "plugins.linkCommand": reserveSlot(ASYNC, "high", "the plugin's link command runs twice"),
  "plugins.tabCommand": reserveSlot(ASYNC, "high", "the plugin's tab command runs twice"),
  "plugins.call": reserveSlot(ASYNC, "high", "the plugin's method runs twice"),
  "plugins.approvalAsk": legacy("read-only: computes ApprovalSheet data; replay is harmless", "none", "reads the current approval state"),
  "plugins.approve": legacy(OUTSIDE, "none", SAME),
  "plugins.tileImages": legacy(OUTSIDE, "none", "writes the same images again"),
  "plugins.noteSnapshot": legacy(OUTSIDE, "none", "writes the same picture again"),
  "plugins.linkTarget": legacy("a plugin's web part asks where a link goes (it may open a chat)", "low", "the link target is opened again"),
  "plugins.loaded": legacy("a plugin web part's start report (memory only)", "none", "reported again"),
  "plugins.failed": legacy("a plugin web part's failure report (memory only)", "none", "reported again"),
  "plugins.notice": legacy("a plugin web part's notice (shown, not kept)", "low", "the notice shows twice"),
  "devInstall.install": reserveSlot("the sidebar's Update button presses the waiting install card (the core's own answer path), which restarts the app", "none", "refused: the card is answered"),
  "agy.runtime.install": legacy(ASYNC, "low", "installs the same runtime again"),
  "projects.add": legacy("adds a project bot from a folder; rare, " + OUTSIDE, "low", "answers added: false (the project is there)"),
  "subagent.settle": legacy("a worker's settled flag; not on the M1 path", "none", SAME),
  "link.authorize": legacy("authorizes a link a line asked for; not on the M1 path", "none", SAME),
  "storage.add": legacy(OUTSIDE, "low", "the same paths are added again (the list keeps one of each)"),
  "storage.remove": legacy(OUTSIDE, "none", "refused or nothing: already removed"),
  "waiting.ignore": legacy("the waiting list (core memory and settings)", "none", SAME),
  "engineDefaults.applyAll": legacy(OUTSIDE, "none", SAME),
  "skills.setBot": legacy("settings.json botSkills (the core's settings write)", "none", "sets the same value again"),
  "skills.common": legacy("settings.json pending shared-skill edits, and the shared folder when no bot runs", "low", "marks the same pending edit again (or finds it applied)"),
  "skills.apply": legacy("the shared skill folder (links) and settings.json", "low", "nothing pending is left: no change"),
  "externalMcp.setBot": legacy("settings.json botExternalMcp (the core's settings write)", "none", "sets the same value again"),
  "tickets.pane": legacy("ticket mode's pane: reads runs, dismisses a row, takes a filing back, the once-per-host approval", "none", SAME),
  "bot.configure": legacy("a bot's head settings (bot.json), applied by the core's head restart rules", "none", SAME),
  "bot.alwaysAllowed.remove": legacy("a bot's bot.json alwaysAllowed (the core's settings write)", "none", "nothing: already removed"),
  "bot.restart": reserveSlot("requests a head restart before its next message", "medium", "can schedule another restart after the first is consumed"),
  "files.add": legacy("the input box's files (core memory)", "low", "a second copy of the files waits in the input box"),
  "files.data": legacy(ASYNC, "low", "a second copy of the file waits in the input box"),
  "files.remove": legacy("the input box's files (core memory)", "none", "already removed"),
  "heads.set": legacy("a bot's heads (bot.json), applied by the core's head rules", "none", SAME),
  "heads.answerWith": legacy("a bot's heads (bot.json)", "none", SAME),
  "handoff.stop": legacy("stops a hand-off between heads (core memory)", "none", "already stopped"),
  "rounds.stop": legacy("stops the heads' rounds (core memory)", "none", "already stopped"),
  "doctor.updateClaude": legacy(ASYNC, "low", "joins the update that is running, or runs `claude update` again"),
  "agent.move": legacy(ASYNC, "low", "refused: the agent already moved"),
  "agent.message": reserveSlot(ASYNC, "high", "the agent gets the message twice"),
  "agent.stop": legacy(ASYNC, "none", "already stopped"),
  "card.redo": reserveSlot("keeps the older wire command and its refusal", "none", "the core refuses: there is no card for that worker"),
  "subbot.close": legacy(ASYNC, "low", "refused or nothing: already closed"),
  "subbot.discuss": reserveSlot("makes a child chat (projects.json, core memory)", "medium", "a second room, \"Discuss 2\", is made"),
  "tabs.bind": legacy("binds a tab in tabs.json and may create a sub bot in projects.json", "low", "reuses the existing tab and its dedicated bot"),
  "chat.shown": legacy("what the window shows (core memory, unread counts)", "none", SAME),
  "chat.read": legacy("unread counts (bot.json)", "none", SAME),
  "component.command": reserveSlot("runs a component's command (a process)", "high", "the component's command runs twice"),
  "component.save": legacy("a component's saved data (its folder)", "none", "saves the same data again"),
  "component.report": reserveSlot(ASYNC, "medium", "the report is sent twice"),
  "component.revert": reserveSlot("Maintainer's git work on a component", "medium", "may revert one more change, or be refused"),
  "chat.feedback": reserveSlot(ASYNC, "medium", "the feedback is sent twice"),
  "chat.badChart": reserveSlot(ASYNC, "medium", "the redraw request and the chart case are sent twice"),
  // SSH satellites (R04): botlingd's own registry (server.db `satellites`, src/server/satellites), answered before the core.
  "machinePrompts.set": reserveSlot("the per-machine instructions file in the data folder: an older text sent again must not replace a newer one", "low", SAME),
  "satellites.list": read,
  "satellites.add": reserveSlot("the satellite registry (server.db), written in its own transaction", "low", "refused: the alias is already a satellite"),
  "satellites.rename": reserveSlot("the satellite registry (server.db), written in its own transaction", "none", SAME),
  "satellites.setFolders": reserveSlot(ASYNC, "none", "resolves and sets the same folders again"),
  "satellites.remove": reserveSlot("the satellite registry (server.db), written in its own transaction", "none", "refused: already removed"),
  // R05: the window's wake hint; the SSH masters live in botlingd's memory, nothing is written.
  "satellites.wake": reserveSlot("the satellites' SSH masters live in botlingd's memory (supervisor.ts)", "none", "a second wake checks again; no new connection"),
  "satellites.aliases": read,
  "satellites.setup": reserveSlot("the setup run lives in botlingd's memory (setup-runs.ts) until it records the bundle in server.db", "low", "refused: a setup of that satellite is already running"),
  "satellites.retry": reserveSlot("the satellites' SSH masters and links live in botlingd's memory", "none", "a second retry nudges again; no second connection"),
  // R18: a preview's bytes, relayed to the satellite as `peer.content.read` (req only, local window only).
  "satellites.content.read": read,
  "satellites.content.cancel": read,
  "routines.change": legacy("a bot's routines (routines.json); the core drops a repeated add with the same requestId", "low", "an add without a requestId makes a second routine"),

  // A primary's asks of a satellite (design P): `req` on a peer link only.
  "peer.worker.start": peer,
  "peer.worker.send": peer,
  "peer.worker.cancel": peer,
  "peer.worker.status": peer,
  "peer.worker.approve": peer,
  "peer.content.read": peer,
};

export function routeOf(type: CommandType): CommandRoute {
  return COMMAND_ROUTES[type];
}

/** The legacy table as Markdown (written to the M1 artifacts; `npm run` is not needed: a test prints it). */
export function legacyTable(): string {
  const rows = Object.entries(COMMAND_ROUTES)
    .filter((entry): entry is [string, Extract<CommandRoute, { kind: "legacy" }>] => entry[1].kind === "legacy")
    .sort(([a], [b]) => a.localeCompare(b));
  const lines = ["| Command | Why it is not converted (M1) | Re-run risk | What a second run does |", "|---|---|---|---|"];
  for (const [type, route] of rows) lines.push(`| \`${type}\` | ${route.why} | ${route.risk} | ${route.rerun} |`);
  return lines.join("\n");
}
