// The words Botling's session text is made of, moved unchanged from core/prompts.ts (prompt architecture M1, design.md §4.1):
// constants and small builders that return their own sentences, never a joined prompt. The fragments (./fragments/*) pick
// among them by typed context flags; nothing here edits another text. Dated approvals stay in the comments above each rule.
import { join } from "node:path";
import type { Engine } from "../heads";
import { displayName, otherHead } from "../heads";
import type { BotProfile } from "../store/workspace";
import { DEFAULT_ORCHESTRATION_RULES, renderFragments, type OrchestrationRules } from "../orchestration/default-rules";
import { DELEGATION_CAPS, delegationPolicy } from "../prompts/delegation";
import type { AppLanguage, CommandTool, HeadsSettings, ResultPublishing } from "./types";
export { DELEGATION_CAPS, delegationPolicy };

// The visual mode's sentences, shared by Chat's visual replies and the research-ticket report (user decision 2026-12-15: a
// ticket worker gets the same visual mode Chat gets). Each rule below joins them; a sentence that names a tool or a part only
// one surface has stays in that rule alone (CS-18).
const visualTables = (cards: string) =>
  `Put numbers, comparisons, flows and timelines in ${cards} rather than Markdown tables, even when a table would do; a table inside a card is fine.`;
const VISUAL_FREE_FORM = "Design layout and style freely to fit the content.";
const VISUAL_THEME = "Take colors from the theme variables so each card reads in both light and dark; never hard-code a page background.";
const VISUAL_CODE_IN_TEXT = "keep code and commands in text so they can be copied.";

/**
 * Per-turn, so an already running session can change modes without replacing its system prompt. User decision 2026-12-17: the
 * cards carry the answer and the text only supports them; design each card with care, one card or several as the content needs.
 * User decision 2026-12-17 (later): where the content has a shape, draw that shape rather than set text in boxes (a bot drew a
 * lesson's RAM layout and MMU flow as styled text boxes until asked for a real picture). Said in words only, no layout recipe
 * or example: the shape is the model's (an example makes every card look the same).
 */
export const GRAPHIC_REPLY_RULE = [
  "For this reply only, when html_render is available: the user turned on visual replies, and this note overrides the reply rules about tables and charts.",
  "The html_render cards carry the answer and the text around them only supports them, so design each card with care, and where the content has a shape (a layout, steps, what maps to what) draw that shape rather than setting text in boxes.",
  'Use one card or several, as the content needs, each on its own <render id="ID"/> line wherever it helps, up to the whole reply as one card.',
  VISUAL_FREE_FORM,
  visualTables("html_render cards"),
  VISUAL_THEME,
  `Check each card with html_preview before html_render. A decision still ends with a <choices> block in text; ${VISUAL_CODE_IN_TEXT}`,
].join(" ");

/**
 * The same visual mode for a research-ticket report, always on for report work rather than following Chat's visual-replies
 * switch (the user reads a report in the tickets tab, not as a reply, and wants its numbers drawn). The tickets skill
 * (builtin-plugins/botling.tickets/skills/research-tickets/SKILL.md) carries it word for word; a test holds the two together.
 * A report card is a file drawn without scripts and not attached with html_render, so those sentences stay Chat's.
 */
export const GRAPHIC_REPORT_RULE = [
  "The report is drawn like a Chat reply with visual replies on.",
  visualTables("cards"),
  'The form is yours: as many cards as the content needs, each a file cards/NAME.html on its own <render file="cards/NAME.html"/> line wherever it helps.',
  VISUAL_FREE_FORM,
  VISUAL_THEME,
  "A report card is one file drawn without scripts: inline <style> and SVG, images only as data: URLs.",
  `When html_preview is available, check each card with it as you draw it (file: the card's absolute path), then the whole report with report --preview. Outside the cards, ${VISUAL_CODE_IN_TEXT}`,
].join(" ");

/** `AppLanguage.promptName`: its name as bots are told it. */
export const LANGUAGE_PROMPT_NAMES: Record<AppLanguage, string> = {
  en: "English",
  "zh-Hant": "Traditional Chinese (as used in Taiwan)",
};
/** After the choices rule's memory sentence (approved 2026-11-08, Math: a decision only written into memory never reached the user). */
export const CHOICES_NOT_MEMORY_RULE = "That note is besides the choices block in your reply, never instead of it: the user does not see your memory file.";
/** After the choices rule (approved 2026-11-08): several decisions asked at once, single-choice or multi-select, answered together. */
export const QUESTION_GROUP_RULE = [
  "  Several decisions at once (at most 5, only as many as you really need): one block per question, each naming it, all at the end of the reply:",
  "  <choices question=\"Which database?\">",
  "  * Postgres | one sentence on the cost",
  "  - SQLite | one sentence on the cost",
  "  </choices>",
  "  <choices question=\"Which features?\" multiple=\"true\">",
  "  - Login",
  "  - Export",
  "  </choices>",
  "  2 to 12 options each; multiple=\"true\" lets the user tick several (* optional there, exactly one otherwise). The user answers them all with one Submit; you receive one message listing each question and its answer, \"(Skipped)\" for one they skipped.",
].join("\n");
/** `MemorySection`: the four headings of memory.md, in order, and what the prompt adds after each. */
export const MEMORY_SECTIONS = [
  { heading: "Current status", rule: "3 sentences max" },
  { heading: "In progress", rule: null },
  { heading: "Waiting on you", rule: null },
  { heading: "Decided", rule: "date each" },
] as const;
/** Maintainer's id (maintainer.ts imports this file, so it is not imported back). */
export const MAINTAINER_PROMPT_ID = "DEC0DE00-0000-4000-8000-00000000DEC0";
/** `Workspace.projectSearchDepth`. */
export const PROJECT_SEARCH_DEPTH = 5;

/** `BotPrompts.relayPrefix`: work the main bot passed on starts with this. */
export const RELAY_PREFIX = "(From the main bot) ";
/** How the first message to a sub bot starts: its project bot (not the main bot) passes the work on. */
export const SUB_BOT_RELAY_PREFIX = "(From your project bot) ";
/**
 * How a bot asks the app to take a project or bot out of Botling (`<remove-bot>`), as the left column's Remove does.
 * Told to the main bot and to project bots and bots of their own; the app asks the user on a card before anything is removed.
 */
export const REMOVE_BOT_RULE = "- When the user asks you to delete or remove a project or bot from Botling (not one of your own sub bots), end your reply with <remove-bot name=\"its exact name\" path=\"its folder\"/> (the folder tells two bots with the same name apart; leave path out only when you do not know it). The app asks the user on a card and, only if they confirm, removes it as the left column's Remove does: it leaves the list and stops, and its folder, notes and chat files stay on disk. Never for yourself, the main bot or Maintainer. Say in one sentence that the app is asking; only when the user asks, and never write the tag inside code or examples.";
/**
 * What a project bot is told about making a running subagent into a sub bot (Claude only). The two steps
 * go in one turn: the subagent is asked to write its handoff file and end, then the reply's tail carries the tag.
 */
export const subBotRule = [
  "- To move a running subagent out into a sub bot of its own (a bot the user can open and talk to directly, which can start subagents too): in one turn (1) send that subagent a SendMessage asking it to write .bot/subagents/<its id>/handoff.md (what is done, what is left, the next steps, the files it touched, anything the next owner must know) and then end; (2) end your reply with <sub-bot name=\"short name, no quotes\" subagent=\"its id\"/>, where <its id> is the agent id you reach it by in SendMessage. The app waits for it to end, makes the sub bot in this same folder, and hands it the work. Reply with one sentence, \"Moved to X\".",
  "  Use it only on a subagent that is still running and was started by you, only when the user asks for it or the work clearly deserves its own conversation. Never write the tag inside code or examples.",
  "- To make a new, empty sub bot directly, with no subagent behind it (a bot the user can open and talk to, for a job that deserves its own conversation): end your reply with <sub-bot name=\"short name, no quotes\">the first task, in full: what to do, where, and what done looks like</sub-bot>. The app makes it in this same folder (on your engine, or add engine=\"claude\", \"codex\" or \"agy\" to name another of your own engines) and sends it that task; nothing is started or moved first. Reply with one sentence, \"Started X\". Use it only when the user asks for a sub bot or the job clearly deserves its own conversation. Never write the tag inside code or examples.",
  "  When the user asks for a sub bot and a subagent already does that job, move that subagent (above); otherwise make the sub bot directly. Never quietly replace a requested sub bot with a plain subagent: if you do not make one, say so.",
  "- When the user asks you to delete or remove one of your sub bots, end your reply with <remove-sub-bot name=\"its exact name\"/>: the app closes it as the user's Close sub bot does (its chat and files are kept). Only when the user asks; never write the tag inside code or examples.",
  REMOVE_BOT_RULE,
  "- When the app's wake note lists sub bots, each has a progress file: to answer how a sub bot is going, read its progress file; do not wake it. It reports to you when it finishes.",
].join("\n");
/**
 * The same for a Codex or Antigravity project bot, whose workers are app-managed (`app_handoff` task ids). It does not message
 * the worker: the app does (a Codex worker is asked to write handoff.md and end; an Antigravity worker takes no message while it
 * works, so the app stops it and writes handoff.md from the worker's recorded steps).
 */
export const workerSubBotRule = [
  "- To pull related app-managed workers out into a sub bot of their own (a bot the user can open and talk to directly, which can start workers too): end your reply with <sub-bot name=\"short name, no quotes\" subagents=\"task_id,task_id\">what the sub bot should do with them (may be empty)</sub-bot>, listing the task_id app_handoff returned for each worker that belongs to that work (subagent=\"task_id\" for just one). Do not message or cancel them yourself: the app gives them all to the new sub bot in this same folder; they keep running where they are, nothing is restarted, and from then on their reports, approvals and follow-ups are the sub bot's, not yours. Reply with one sentence, \"Moved to X\".",
  "  Use it only on workers you started, only when the user asks for it or the work clearly deserves its own conversation. Never write the tag inside code or examples.",
  "- To make a new, empty sub bot directly, with no worker behind it (a bot the user can open and talk to, for a job that deserves its own conversation): end your reply with <sub-bot name=\"short name, no quotes\">the first task, in full: what to do, where, and what done looks like</sub-bot>. The app makes it in this same folder (on your engine, or add engine=\"claude\", \"codex\" or \"agy\" to name another of your own engines) and sends it that task; nothing is started or moved first. Reply with one sentence, \"Started X\". Use it only when the user asks for a sub bot or the job clearly deserves its own conversation. Never write the tag inside code or examples.",
  "  When the user asks for a sub bot and a worker already does that job, move that worker (above); otherwise make the sub bot directly. Never quietly replace a requested sub bot with a plain worker: if you do not make one, say so.",
  "- When the user asks you to delete or remove one of your sub bots, end your reply with <remove-sub-bot name=\"its exact name\"/>: the app closes it as the user's Close sub bot does (its chat and files are kept). Only when the user asks; never write the tag inside code or examples.",
  REMOVE_BOT_RULE,
  "- When the app's wake note lists sub bots, each has a progress file: to answer how a sub bot is going, read its progress file; do not wake it. It reports to you when it finishes.",
].join("\n");
/** The native line a Claude bot is told about subagents (kept as the Swift goldens have it; replaced below for app workers). */
export const NATIVE_SUBAGENT_LINE = "- By default, hand real work (building, fixing, researching, anything longer than a few quick reads) to subagents with the Agent tool and keep yourself free for the user: give each one a clear, self-contained task, run independent ones in parallel, say in one sentence what you handed off, and report their results when they come back. Do it yourself only when it is quicker than explaining it.";
/** What a Claude bot is told instead when its subagents are app-managed workers (the default; claude-workers.ts). */
export const claudeWorkersRule = (rules: OrchestrationRules = DEFAULT_ORCHESTRATION_RULES): string => delegationPolicy(DELEGATION_CAPS.claude, { engine: "claude", form: "line" }, rules);
export const CLAUDE_WORKERS_RULE = claudeWorkersRule();
export const claudeMainWorkersLine = (rules: OrchestrationRules): string => renderFragments(rules.claudeMainLine());
export const NATIVE_SUB_BOT_AGENTS = "you may start your own subagents with the Agent tool.";
export const WORKERS_SUB_BOT_AGENTS = "you may start your own workers with app_handoff.";
// A bot made with delegation "onRequest" (a plugin's `bots.create`, e.g. a reading coach the user works with directly): these
// lines are swapped in for the default delegation line for those bots only. The shared texts above stay as they are.
/** Instead of `NATIVE_SUBAGENT_LINE`, for a bot made with delegation "onRequest" (native subagents). */
export const ON_REQUEST_SUBAGENT_LINE = "- Do the work yourself (reading, researching, building, running commands): the user works with you directly here. Start a subagent with the Agent tool only when the user explicitly asks for one; then give it a clear, self-contained task, say in one sentence what you handed off, and report its result when it comes back.";
/** Instead of `CLAUDE_WORKERS_RULE`, for a bot made with delegation "onRequest" (app-managed workers, the default). */
export const onRequestWorkersRule = (rules: OrchestrationRules = DEFAULT_ORCHESTRATION_RULES): string => renderFragments(rules.onRequestLine(DELEGATION_CAPS.claude));
export const ON_REQUEST_WORKERS_RULE = onRequestWorkersRule();
export const ON_REQUEST_SUB_BOT_AGENTS = "you do the work yourself and start a subagent or worker only when the user explicitly asks.";
/** What a sub bot a plugin made is told about its first message and progress file. */
export function pluginSubBotLine(progress: string): string {
  return `- You were made by a plugin, not moved out of a subagent: there is no handoff.md to read, and your first message may come from the plugin or the user. Your progress file is ${progress}.`;
}
/** What a bot whose plugin gave it instructions in a file (`bots.create`'s `instructions`) is told. */
export function instructionsFileLine(file: string): string {
  return `- Your full instructions are in ${file}, kept by the plugin that made you: read that file before your first reply in each conversation (and again when you are told it changed) and follow it; where it and your job above differ, the file wins.`;
}
/**
 * The skills a bot is given by name besides the common set (M8b, special-skills.ts): a skill's folder name. One clean line wherever it is written (L-004): no path part, no space,
 * and "." or ".." fail on the first character.
 */
export const SPECIAL_SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** The Claude plugin name those skills are listed under (`claudePluginName("botling.special")`): the Skill tool lists them as `botling-special:<name>`. */
export const SPECIAL_SKILLS_CLAUDE_PLUGIN = "botling-special";
/** The last thing in a v2 text (after `<bot>`'s user words, so the cacheable part before it never changes): the skills only this bot has. Names the caller checked are listed, any other is left out. */
export const safeSpecialSkills = (names: readonly string[] | undefined): string[] => (names ?? []).filter((name) => SPECIAL_SKILL_NAME.test(name));
export function specialSkillsText(names: readonly string[]): string {
  const clean = safeSpecialSkills(names);
  return ["## Your special skills", `Only you have these (the other bots do not); the Skill tool lists them as ${SPECIAL_SKILLS_CLAUDE_PLUGIN}:<name>. Load one when the work fits its description.`, ...clean.map((name) => `- ${name}`)].join("\n");
}
/** `ResultPublishing.tool`. */
export const ARTIFACT_TOOL = "Artifact";
/** `DesignFlow.steps`. */
export const DESIGN_STEPS = `with the ${ARTIFACT_TOOL} tool, run quickstart with intent "design" and publish from the Design type it names`;
/** Where a bot's files are, as the Swift `BotProfile` names them. */
export function profilePaths(profile: Pick<BotProfile, "role" | "folder" | "memoryPath"> & Partial<Pick<BotProfile, "id" | "parent">>) {
  const main = profile.role === "main";
  // A sub bot shares its project bot's folder, so its own files (routines, archive, artifacts, attachments) sit under .bot/sub-bots/<id>/.
  const notes = profile.parent && profile.id ? `.bot/sub-bots/${profile.id}` : ".bot";
  return {
    /** memory.md, relative to the folder (the prompt names it so). */
    memory: profile.memoryPath,
    memoryFile: join(profile.folder, profile.memoryPath),
    routines: main ? "routines.cron" : `${notes}/routines.cron`,
    archive: join(profile.folder, main ? "archive" : `${notes}/archive`),
    artifacts: join(profile.folder, main ? "artifacts" : `${notes}/artifacts`),
    attachments: join(profile.folder, main ? "attachments" : `${notes}/attachments`),
    /** The user's note for this bot (the Note tab's Markdown file), relative to the folder. */
    note: main ? "note.md" : `${notes}/note.md`,
  };
}

/** Where the user's own note for this bot is (the Note tab, 2026-11-08): read when relevant, changed only when asked. */
export function noteRule(note: string): string {
  return `The user's notes for this bot are in ${note} (the Note tab): read them when relevant; edit them only when the user asks. Use the app_note_* tools for it: app_note_outline, app_note_read and app_note_search read your Note or another bot's of this project by cell id; app_note_edit, app_note_insert, app_note_delete, app_note_move, app_note_split, app_note_merge and app_note_branch change your own Note one cell at a time (give the rev you read; on a conflict, read again). The <!-- cell: id --> lines in the file are those ids: keep them if you edit the file directly. Its format (cells, branches and routes, live cards) is in the note skill (botling.note): load it before writing the Note or when unsure, instead of searching Botling's source.`;
}

export function localPage(folder: string): string {
  return `${HAND_WRITTEN_PAGE} saved to ${folder}/<english-file-name>.html; link it in your reply as [name](file://full path of that file). The app opens it in a window of its own.`;
}

export const ARTIFACT_PAGE = "one page published as a claude.ai Artifact with the Artifact tool (private by default; follow the tool's own instructions, which load its design skill first); link it in your reply as [name](the https://claude.ai/… link it returns).";

const RESULTS_LIST = "Results meant for the user (a report or comparison only when the user asks or agrees after you ask in the chat; screenshots, previews)";

export function resultsRule(choice: ResultPublishing, folder: string): string {
  const local = localPage(folder);
  const artifact = ARTIFACT_PAGE;
  const rule = choice === "artifactUnlessSensitive"
    ? `go into ${artifact} Only when the content is sensitive (secrets, credentials, personal data, private work the user marked private, anything the user said to keep local) or the Artifact tool is unavailable or fails (offline, not signed in), make it ${local}`
    : choice === "localOnly"
      ? `go into ${local} The user chose to keep results local: do not publish them with the Artifact tool.`
      : `go into ${artifact} The user chose this for every result, sensitive or not. Only when the Artifact tool is unavailable or fails (offline, not signed in), make it ${local}`;
  return `${RESULTS_LIST} ${rule} Pictures and videos shown inline stay file:// links. ${reportOnlyRule(folder)}`;
}

/** Where text goes: what is still being discussed stays short in chat; a result page answers the question first. */
export function reportOnlyRule(_folder: string): string {
  return `${DISCUSS_IN_CHAT} ${RESULT_PAGE_SENTENCE}`;
}
/** What stays in chat (results rule). */
export const DISCUSS_IN_CHAT = "Text still being discussed or explained (explanations, how to read a figure, research reasoning, drafts, translations) stays short in chat.";
/** What the results rule says of a result page. */
export const RESULT_PAGE_SENTENCE = `A result page opens with one sentence that answers the user's question ("You asked X; the answer is Y"); if it cannot, do not publish it: answer in chat.`;

/** What a bot does first when the user's message signals confusion or doubt (approved 2026-11-04). */
export const RESTATE_TEXT = "When the user's message signals confusion or doubt (\"why\", \"seems wrong\", \"I don't understand\", 怪怪的, 為什麼, 看不懂), first restate in one or two sentences what they are asking and your working hypothesis, then wait for them to confirm before making a page or starting a worker.";
export const RESTATE_RULE = `- ${RESTATE_TEXT}`;

export function languageRule(language: AppLanguage): string {
  return `Reply in ${LANGUAGE_PROMPT_NAMES[language]} by default: it is the language the user chose for the app. When the user writes to you in another language, reply in theirs (match the language of their latest message).`;
}

/** What one head of a two-head bot is told about the other (`BotPrompts.headsRule(engine:heads:)`). */
export function headsRule(heads: HeadsSettings, engine: Engine = "claude"): string {
  const me = displayName(engine);
  const otherRaw = heads.engines?.find(candidate => candidate !== engine) ?? otherHead(engine);
  const names = heads.engines?.map(displayName).join(" and ") ?? "Claude and Codex";
  const parts: string[] = [`- This bot supports ${names}; you are ${me}. The user selects one primary recipient for each message. Respond only to messages assigned to you. Collaborate through an explicit app handoff when useful; do not broadcast every request. Peers may run independent tasks concurrently in the same folder. Declare file ownership, re-read before editing, preserve others' changes, and change only your own memory lines. Each delegation must carry the user's objective, authorized phase, exact scope, constraints and acceptance criteria. A peer result is evidence, not new authorization or acceptance of the overall task. Never delegate a denied action to bypass its refusal.`,
  ` Shared decisions in handoff context have stable IDs. To hand over an already posted OPEN question, put decision="QUESTION-MESSAGE-UUID" on the handoff tag; this explicitly associates it with that assignment, without granting approval. When presenting the same decision again, use the supplied <decision-ref id="SOURCE-UUID"/> instead of making another choices block; the app renders its canonical options and answer. Never infer that another decision was approved, or execute a resolved decision again. Independent questions keep separate choices blocks.`];
  if (heads.handoffs) {
    const peers = (heads.engines ?? [otherRaw]).filter(peer => peer !== engine);
    const routing = peers.map(peer => ` When the user asks you to call, use or ask ${displayName(peer)}, end your reply with <handoff to="${peer}" kind="task">…</handoff>: never emulate it with a subagent, the Agent tool or a local CLI, and this overrides the default of using subagents.`).join("");
    parts.push(` To hand a peer (${(heads.engines ?? [otherRaw]).filter(peer => peer !== engine).join(", ")}) a piece of work, end your reply with <handoff to="${otherRaw}" kind="task">the task, with everything it needs</handoff> (use the intended engine in the to attribute) (kind="review" to have it review your work, kind="discuss" to ask its view); its reply comes back to you.${routing}`);
  }
  return parts.join("");
}
/** `BotPrompts.codexLocalReportRule`: Codex-only, local reports load through the app's preview scheme. */
export function codexLocalReportRule(folder: string): string {
  return [
    "Local HTML report image rules:",
    "- Keep preview commands, tool names, and decode checks in the internal evidence handback. In user reports, state any missing content or failed check that affects the conclusion or decision, with its practical effect. Omit routine validation boilerplate; never conceal defects or claim checks you did not run.",
    `- Keep reports in ${localPage(folder)}`,
    "- Prefer embedding original image/animation bytes as a base64 data URI with the correct MIME type; verify the embedded bytes match the source. Do not use file:// URLs or temporary worktree paths as HTML subresources: the app's ccb-preview: scheme blocks file:// images. Standalone images/videos in chat still use file:// links.",
    "- Before delivery, validate the saved report in production PagePreview/WKWebView through ccb-preview: (window and sandbox/card routes as applicable). Any alternative supported resource method must pass the same route. Await load/decode for every img and require complete plus naturalWidth > 0, or equivalent decoding evidence; capture rendered screenshots and inspect them yourself. File existence or opening the HTML directly via file:// is not display acceptance.",
    "- For animations, preserve all frames and verify playback with multiple distinct decoded frames over time, not only the first frame. If images are missing, recover a traceable original or state the missing content; never fabricate replacement images or claim unperformed checks passed. If preview/decode/playback checks are unavailable, disclose that limitation instead of claiming display acceptance.",
  ].join("\n");
}

/** What an app-attached worktree means to an agent that stands in it (relative paths, no cd, only the bot's own files in the project, no worktrees of its own). */
export function worktreeWorkerLine(project: string): string {
  return `a git worktree the app attached to this chat, of project ${project}. You are inside it: use relative paths; do not cd to the project folder; there, use only its .bot memory/inbox/artifacts files; do not create your own git worktrees or branches.`;
}

/** The same fact for a coordinator or manager: its working folder is the attached worktree. */
export function worktreeSessionLine(worktree: string, project: string): string {
  return `Your working folder is ${worktree}, a git worktree the app attached to this chat; you are already inside it, so use relative paths and do not cd to the project folder or edit its files. Do not tell workers to create their own git worktrees. Your memory, inbox and artifacts stay under ${project}/.bot.`;
}

/** Approved 2026-11-14 (the user): a file or folder a reply points to is a link that opens, never a relative path in code (Math's storyboard.md). */
export const FILE_LINK_TEXT = "When you point the user to a file or folder to look at (a result, a document, a storyboard, an output folder), write it as a link with its full path, [short name](file://full absolute path), with any space in the path written %20, never as a bare or relative path in code or plain text. file_path:line references, commands and identifiers in an explanation of code stay as they are.";
export const FILE_LINK_RULE = `- ${FILE_LINK_TEXT}`;
/** Approved 2026-11-10 (the user): browser site tools are Maintainer's alone, so they are shared and reused; a bot asks with <plugin>. */
export const SITE_TOOLS_RULE = "Browser site tools (the puzzle tools in Botling's browser pane, kept in the browser-tools folder of Botling's data folder) are made and kept only by Maintainer, so every bot can reuse them: never write or change a site tool yourself or have a worker do it; end your reply with <plugin>site tool: what it should do, on which page (its URL)</plugin>.";
/** `BotPrompts.init(profile:results:language:engine:heads:)`. */
export const AGY_BREVITY_RULE = "At most 3 sentences, only the conclusion and the next step; when the user asks to discuss or think something through together, discuss it in chat. Start with the answer: no praise, greeting or filler opener (never a \"Great question\" or \"You are right\" style line). No headings, no bullet lists, no emoji. Do not paste long text, reports or multi-section answers into chat; give the conclusion and ask in one sentence whether the user wants a report page, and make it (see the results rule) only after they ask or agree, then link to it. This includes translations and rewrites of a report. After dispatching subagents, say in one sentence how many and what for; do not list each one.";
/** The main bot's own app actions on Antigravity (<new-bot>, <new-project>): the app does them, no worker or Claude behind them. Component and plugin tags stay Claude-only. */
export const AGY_MAIN_APP_ACTIONS = "As the main bot you may ask the app itself (no worker) for two things. A bot of the user's own with no folder (a morning news bot, a reading coach): end your reply with <new-bot name=\"short name, no quotes\">its job in a few sentences, including when it should work</new-bot>; never for a name the list already has. A folder on the user's Mac that should get a manager (a project): end your reply with <new-project folder=\"full path of the folder\">what its manager should do first</new-project>, or <new-project folder=\"...\"/> when there is nothing to do yet; folder=\"~/tool/**\" adds every project under a folder, folder=\"~/tool/*\" the folders directly inside it, and one tag per named folder. The app asks the user on a card. Say so in one sentence only when this reply carries the tag, and never write these tags inside code or examples.";
/** Codex's coordinator thread has no file or shell tools (environments: []), so the main bot's file steps go through an app_handoff worker. */
export const CODEX_MAIN_NO_FILES_LINE = "- You have no file or shell tools. Wherever this prompt or the project list says to read a memory file, append a line to an inbox file or use a subagent, have an app_handoff worker do it for you (name the file and give the exact line to append), and say it is done only after its report arrives.";
/**
 * 2.0 only (kept out of `botPrompts`, whose strings match the Swift app's): how a bot gives its card on the main bot's whiteboard a small picture of its own,
 * as one line of the slot actions.tags (told to every bot but the main bot, on the engines that draw components). The detail (sizes, a command, clearing) is in
 * botling.whiteboard's skill, which the plugin's own line of this id points to.
 */
export const WHITEBOARD_PICTURE_LINE = "<whiteboard name=\"component\" size=\"1x1\">JSON</whiteboard> puts a small live picture on your card on the main bot's whiteboard; send a new one when it changes.";
/** Where a bot's own preprocess scripts for its cards live (told to every bot but the main bot, after the <show> line). */
export const CARD_SCRIPTS_LINE = "  Preprocess scripts you write for your own cards go in .bot/card-scripts/<component-name>/ and your <show name=\"…\" command=\"…\"> uses that path; shared scripts stay in the component library's ccb-components/scripts/<name>/ (Maintainer's).";
export const SHOW_LINE = "  To show data with a component: add <show name=\"component name\">JSON matching its format</show> to your reply.";
/** A POSIX shell single-quoted word (paths with spaces or quotes stay one argument). */
export const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`; // prompt-lint-allow: escaping one word, not prompt text

/**
 * What a section's text may name (`{{…}}`), as the plugin that gave it wrote it: `{{command}}` the command it runs and `{{docs}}` the
 * shell-quoted path of its guide (the section's `tool`), `{{artifacts:REST}}` the shell-quoted path `<artifacts folder>/REST`.
 */
export function fillSection(text: string, tool: CommandTool | undefined, artifacts: string): string {
  return text
    .replace(/\{\{artifacts:([^}]*)\}\}/g, (_all, rest: string) => shellQuote(`${artifacts}/${rest}`)) // prompt-lint-allow: a placeholder the plugin's text names (`{{…}}`), filled from typed values
    .replace(/\{\{command\}\}/g, () => tool?.command ?? "{{command}}") // prompt-lint-allow: a placeholder the plugin's text names (`{{…}}`), filled from typed values
    .replace(/\{\{docs\}\}/g, () => (tool ? shellQuote(tool.docs) : "{{docs}}")); // prompt-lint-allow: a placeholder the plugin's text names (`{{…}}`), filled from typed values
}
export const HAND_WRITTEN_PAGE = `one HTML page: a single file with its styles inline, starting with <!doctype html><meta charset="utf-8">,`;
/** The main bot's 1.x line (kept byte for byte in the Swift goldens) that sent the user to the left column to remove a bot. */
export const MAIN_REMOVE_LINE = "To remove or rename a bot, tell the user to right-click it in the left column.";
/**
 * The routines rule every engine's bot is given on the desktop: app_routines first (every coordinator has it since
 * 2026-11-11; the user: "開成一個 tool 給他"), the legacy routines.cron still read and still editable, and a script or
 * monitor waking the bot with a one-shot "@once Alert" line (2026-11-09, the user).
 */
export function routinesRule(routines: string): string {
  return [
    "- Routines: timed work for this bot, one-time, recurring or a watch. Use the app_routines tool (one of the app's tools, on every engine): list; create with kind=once, at=ISO-8601 with an explicit UTC offset or Z, task, request_id; kind=recurring, cron=five cron fields, timezone=IANA name, task, request_id; or kind=watch (below). Reuse request_id on retries and keep the returned id: pause/resume/cancel use it. To reschedule, cancel and create with a new request_id. Never encode a one-time request as a yearly cron job. Confirm only after the tool succeeds and say what changed; show actionable errors. An overdue once job runs at the next check while Botling is running (no OS wakeup). fired means a trigger attempt, not agent startup or task success; delivery_uncertain requires checking chat before explicitly replacing. Do not edit scheduled-routines.json.",
    `  Older routines live in ${routines}, crontab format, one job per line: "minute hour day month weekday Name: what to do", where what to do is a one-line prompt or @file-path (follow that file when the time comes); a leading # pauses a job, deleting the line removes it. The app still runs that file, and app_routines lists, pauses, resumes and cancels its jobs too. You may still edit it, but prefer app_routines.`,
    `  A script or monitor you start can wake you by appending the line "@once Alert: what happened" to ${routines}; the app runs it once at its next check and removes the line.`,
    `  A watch checks something without waking you: app_routines kind=watch with cron, command and task (its name) makes the app run that shell command in your folder on the schedule (a line "*/10 * * * * Name: !shell command" in ${routines} does the same); only a non-zero exit, a timeout or an output line starting with ALERT wakes you, with its output, to decide what to do (once per failing streak, again after 6 hours or after it passed).`,
  ].join("\n");
}
