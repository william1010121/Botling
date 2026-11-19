// Everything Botling says to Claude for one bot, ported from the Swift app's `BotPrompts`
// (Sources/ClaudeCodeBotCore/Prompts.swift) for a bot with a Claude head. The same inputs give the
// same text, character for character: test/unit/prompts.test.ts compares this port with strings
// the Swift code itself wrote (test/fixtures/prompts-golden.json, from
// Tests/ClaudeCodeBotCoreTests/DesktopPromptGoldenExport.swift) and with the SHA-256 digests that
// ClaudePromptCompatibilityTests freezes. Edit both sides together, or not at all.
//
// Phase 2b added the Codex head's parts (engine: "codex"): the delegation policy, the local report
// rules, the Codex wake/tidy/handoff/resume notes and the instructions app-managed workers get.
// The Maintainer's component-editor rule is not here (2.0 has no Maintainer).
//
// The text itself is composed by src/core/prompt-arch/ (prompt architecture M1, 2026-11-19): typed fragments in one layout, so `botPrompts` and
// `desktopPrompts` write one text in one go and never patch it afterwards. The words live in prompt-arch/words.ts (re-exported here, so every
// import of this file works as before) and in prompt-arch/fragments/. test/unit/prompt-matrix.test.ts holds the bytes this file gave before.

import { DEFAULT_ORCHESTRATION_RULES, type OrchestrationRules } from "./orchestration/default-rules";
export { VERBATIM_HANDOFF_RULE } from "./prompts/delegation";
import type { Engine } from "./heads";
import { composeSystem, composeWorker } from "./prompt-arch/compose";
import { makeContext, normalize, type NormalInput } from "./prompt-arch/context";
import { LANGUAGE_PROMPT_NAMES, MEMORY_SECTIONS, headsRule, profilePaths, WHITEBOARD_PICTURE_LINE } from "./prompt-arch/words";
import type { AppLanguage, BotPrompts, DesktopProfile, HeadsSettings, PromptInput, PromptSection, ResultPublishing } from "./prompt-arch/types";
export type { AppLanguage, BotPrompts, HeadsSettings, PromptInput, PromptSection, ReportTool, ResultPublishing } from "./prompt-arch/types";
export {
  AGY_BREVITY_RULE, ARTIFACT_PAGE, CHOICES_NOT_MEMORY_RULE, CLAUDE_WORKERS_RULE, CODEX_MAIN_NO_FILES_LINE, FILE_LINK_RULE,
  HAND_WRITTEN_PAGE, LANGUAGE_PROMPT_NAMES, MEMORY_SECTIONS, NATIVE_SUBAGENT_LINE, ON_REQUEST_SUBAGENT_LINE, ON_REQUEST_WORKERS_RULE,
  QUESTION_GROUP_RULE, RELAY_PREFIX, REMOVE_BOT_RULE, REPORT_FIRST_PAGE, REPORT_PAGE_SENTENCES, RESTATE_RULE,
  SITE_TOOLS_RULE, SUB_BOT_RELAY_PREFIX, WHITEBOARD_PICTURE_LINE, claudeWorkersRule, codexLocalReportRule, fillSection,
  headsRule, instructionsFileLine, languageRule, localPage, noteRule, onRequestWorkersRule,
  pluginSubBotLine, profilePaths, reportOnlyRule, resultsRule, routinesRule, shellQuote,
  subBotRule, workerSubBotRule,
} from "./prompt-arch/words";

export const isAppLanguage = (value: unknown): value is AppLanguage => typeof value === "string" && value in LANGUAGE_PROMPT_NAMES;
/** Languages 2.0 shipped and 2.1.0 dropped: a settings.json that still names one reads as English. */
export const REMOVED_LANGUAGES = ["zh-Hans", "ja", "ko"] as const;

/** The language settings.json's `languageChoice` names: itself, English for a removed one, else undefined. */
export const savedLanguage = (value: unknown): AppLanguage | undefined =>
  isAppLanguage(value) ? value : (REMOVED_LANGUAGES as readonly unknown[]).includes(value) ? "en" : undefined;

export const isResultPublishing = (value: unknown): value is ResultPublishing =>
  value === "artifactUnlessSensitive" || value === "localOnly" || value === "artifactAlways";

/** `AppLanguage.preferred`: the first of the system's preferred languages the app has, else English. */
export function preferredLanguage(languages: string[]): AppLanguage {
  for (const code of languages) {
    const parts = code.replaceAll("_", "-").toLowerCase().split("-"); // prompt-lint-allow: parsing a locale code, not prompt text
    switch (parts[0]) {
      case "en": return "en";
      case "zh": {
        const rest = new Set(parts.slice(1));
        if (rest.has("hant") || (!rest.has("hans") && ["tw", "hk", "mo"].some((region) => rest.has(region)))) return "zh-Hant";
        continue;
      }
      default: continue;
    }
  }
  return "en";
}

export const DEFAULT_HEADS: HeadsSettings = { handoffs: true, limits: { discussion: 3, review: 2, handoffs: 6 } };

export const APP_LEAD = "(App: ";
/** The start of the note that wakes a bot, and of the one before it falls asleep. */
export const WAKE_LEAD = `${APP_LEAD}You were just woken up.`;
export const TIDY_LEAD = `${APP_LEAD}You have been idle for a while`;


/** What `botPrompts` was given, by the prompts it made: `desktopPrompts` composes from the same input (a text is composed once, never patched). */
const inputs = new WeakMap<BotPrompts, NormalInput>();

/** `BotPrompts.codexWorkerInstructions`: what app-managed Codex workers are told (never the coordinator's prompt). */
export function codexWorkerInstructions(profile: PromptInput["profile"], language: AppLanguage, workingFolder: string | null = null, rules: OrchestrationRules = DEFAULT_ORCHESTRATION_RULES): string {
  const ctx = makeContext(normalize({ profile, language, engine: "codex", rules }));
  // The folder is the one the caller says the worker starts in, as given.
  return composeWorker({ ...ctx, flags: { ...ctx.flags, tree: workingFolder } }).text;
}

/** `BotPrompts.init(profile:results:language:engine:heads:)`. */
export function botPrompts(input: PromptInput): BotPrompts {
  const normal = normalize(input);
  const ctx = makeContext(normal);
  const { profile, heads, engine } = normal;
  const paths = profilePaths(profile);
  const memory = paths.memory;
  const system = composeSystem(ctx).text;
  const codexWorkerSystem = composeWorker(ctx).text;
  const rule = heads ? headsRule(heads, engine) : "";
  let prompts: BotPrompts;
  if (engine === "agy") {
    prompts = {
      system,
      codexWorkerSystem,
      headsRule: rule,
      wake: `${WAKE_LEAD} Use the supplied saved memory and recent chat as context.)`,
      tidy: `${TIDY_LEAD}. If allowed, update ${paths.memory} with useful facts, preserving its four headings. Report any refusal; otherwise reply OK.)`,
      handoff: `(App: Before switching engines, if allowed, save outstanding work to ${paths.memory}. Report any refusal; otherwise reply OK.)`,
      resume: "(App: Continue using the supplied saved memory and recent chat. If no work remains, reply OK.)",
    };
  } else if (engine === "codex") {
    const inProgress = MEMORY_SECTIONS[1].heading;
    prompts = {
      system,
      codexWorkerSystem,
      headsRule: rule,
      wake: `${WAKE_LEAD} The app supplies your saved memory snapshot below as context. Use it and the recent chat to answer; if no memory exists, treat this as our first meeting. Do not start a worker just to read memory or greet the user.)`,
      tidy: `${TIDY_LEAD} and are preparing to sleep. Use app_handoff to have a worker update ${memory} with what is worth remembering from this conversation; include the actual facts to save, all four section headings, and the limit of 150 lines. The worker must complete the file update before reporting. After an acceptance receipt, END YOUR CURRENT TURN; the app keeps this maintenance operation open until the worker report arrives. When app_task_result arrives, record app_task_checkpoint for its task_id (complete only if the report confirms the update, else blocked), then reply only OK if the memory was saved. If it failed, report the blocker and do not claim the memory was saved.)`,
      handoff: `(App: The model is about to change. Use app_handoff to have a worker write your current work, pending worker task_ids, and next steps into the "${inProgress}" section of ${memory}; include those actual facts in its instructions and preserve the four-section format. After an acceptance receipt, END YOUR CURRENT TURN; the app keeps this maintenance operation open until the worker report arrives. When app_task_result arrives, record app_task_checkpoint for its task_id (complete only if the report confirms the update, else blocked), then reply only OK if the memory was saved. If it failed, report the blocker and do not claim the memory was saved.)`,
      resume: "(App: You just took over with a new model. The app supplies your saved memory snapshot below as context. Use it and the handover briefing rather than launching a worker only to read memory. For unfinished work, follow the app-owned delegation policy and say in one sentence what continues; respect any existing worker's task ownership. If there is no unfinished work, reply only OK.)",
    };
  } else {
    prompts = {
      system,
      codexWorkerSystem,
      headsRule: rule,
      wake: `${WAKE_LEAD} Read ${memory} before answering; if the file does not exist, treat this as our first meeting.)`,
      tidy: `${TIDY_LEAD} and are about to fall asleep. Update ${memory} with whatever in this conversation is worth remembering, keeping the four-section format and under 150 lines. Reply only OK when done.)`,
      handoff: `(App: The model is about to change. Write what you are working on and what comes next into the "${MEMORY_SECTIONS[1].heading}" section of ${memory}, keeping the four-section format. Reply only OK when done.)`,
      resume: `(App: You just took over with a new model. Read ${memory} first; if "${MEMORY_SECTIONS[1].heading}" has work, carry on with it and say in one sentence what you are doing; otherwise reply only OK.)`,
    };
  }
  inputs.set(prompts, normal);
  return prompts;
}

/**
 * The instructions as 2.0 gives them: `botPrompts`, plus the app's own layer composed in (`desktopPrompts`' arguments say which engine's workers the bot
 * uses, the plugins' prompt sections and the orchestration rules). By default the sections are the whiteboard picture line, after the <show> line,
 * for every bot but the main bot; botling.report's report page line follows the results rule, for every bot and Codex worker.
 */
export function desktopPrompts(prompts: BotPrompts, profile: DesktopProfile, engine: Engine = "claude", claudeWorkers = true, sections: readonly PromptSection[] = CORE_PROMPT_SECTIONS, rules: OrchestrationRules = DEFAULT_ORCHESTRATION_RULES, inlineBlocks = false): BotPrompts {
  const input = inputs.get(prompts);
  if (!input) throw new Error("desktopPrompts needs the prompts botPrompts made: it composes the text again with the app's layer, it does not patch the old one");
  const ctx = makeContext(input, { profile, engine, claudeWorkers, sections, rules, inlineBlocks });
  const system = composeSystem(ctx).text;
  const codexWorkerSystem = composeWorker(ctx).text;
  if (system === prompts.system && codexWorkerSystem === prompts.codexWorkerSystem) return prompts;
  const out = { ...prompts, system, codexWorkerSystem };
  inputs.set(out, input);
  return out;
}

/** `BotPrompts.isPlainOK`: the reply is only "OK" (or nothing), punctuation and spaces aside. */
export function isPlainOK(reply: string): boolean {
  const trimmed = reply.replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, ""); // prompt-lint-allow: reading a reply, not writing a prompt
  return trimmed.toUpperCase() === "OK" || trimmed === "";
}

/** `Bot.pauseNote`: the user wrote while the bot worked on something they did not start. */
export const PAUSE_NOTE = "(App: I stopped what you were doing to ask you this. Answer me first; you will be told to carry on with it after.)";
/** `Bot.resumeNote`: the user has been answered; the paused work goes on. */
export const RESUME_NOTE = "(App: Now carry on with what you were doing before the user's message, where you left off.)";
/** `Bot.partsNote`: the user added to a message before it was answered; both go as one. */
export const PARTS_NOTE = "(I sent this in parts before you answered; here is all of it:)\n\n";
/** `Bot.withoutPartsNote`: a third part joins the first two, not a message that already says "in parts". */
export const withoutPartsNote = (text: string) => (text.startsWith(PARTS_NOTE) ? text.slice(PARTS_NOTE.length) : text); // prompt-lint-allow: reading a user message back, not writing a prompt


/**
 * The sections the core gives today. The whiteboard picture line is the first version of botling.whiteboard's
 * section (plugin-extraction.md W3): the same id and bytes, so moving it to the plugin changes no prompt.
 */
export const CORE_PROMPT_SECTIONS: readonly PromptSection[] = [
  { id: "botling.whiteboard.picture", text: WHITEBOARD_PICTURE_LINE, after: "show", roles: ["manager", "bot"] },
];
/** The core's sections with plugins' after them; a plugin's section with the id of a core one takes its place (only its own: the id starts with its name). */
export function withPluginSections(sections: readonly (PromptSection & { plugin: string })[], core: readonly PromptSection[] = CORE_PROMPT_SECTIONS): PromptSection[] {
  const own = (section: PromptSection & { plugin: string }) => section.id.startsWith(`${section.plugin}.`);
  const out: PromptSection[] = core.map((section) => {
    const plugin = sections.find((candidate) => candidate.id === section.id && own(candidate));
    return plugin ? { id: plugin.id, text: plugin.text, after: plugin.after, roles: plugin.roles, ...(plugin.tool ? { tool: plugin.tool } : {}) } : section;
  });
  for (const section of sections) {
    if (out.some((candidate) => candidate.id === section.id)) continue;
    out.push({ id: section.id, text: section.text, after: section.after, roles: section.roles, ...(section.tool ? { tool: section.tool } : {}) });
  }
  return out;
}
