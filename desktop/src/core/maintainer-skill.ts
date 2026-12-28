// Maintainer's on-demand procedure skill (`botling-maintainer`, prompt architecture M5 / B14, design.md §2.4 & §6):
// holds the detailed build-first / component-spec workflow, component shelf & 20-cap rules, responsive component requirements,
// browser site tools & 3-step visual-tool screenshot procedure, /design mockups, <need-folder> and project-to-plugin steps
// so they do not sit in every turn of Maintainer's system prompt.
// Materialized atomically under `<data>/maintainer-skills/botling-maintainer/SKILL.md` and wired ONLY into Maintainer's
// `agentWiring` (Claude `--plugin-dir`, Codex `skillRoots`, Antigravity `config/skills/`), so regular bots never receive it.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./durable/atomic";
import { QUOTE_USER_AGREED } from "./prompt-arch/notes";

/** The skill name (frontmatter `name` and folder name under `<data>/maintainer-skills/`). */
export const MAINTAINER_SKILL_NAME = "botling-maintainer";
/** The Claude plugin wrapper name (`claudeSkillFolders` turns this into `botling-maintainer`). */
export const MAINTAINER_SKILLS_PLUGIN = "botling.maintainer";

/** The full markdown body of `botling-maintainer/SKILL.md` (read on demand by Maintainer). */
export const MAINTAINER_SKILL_TEXT = `---
name: ${MAINTAINER_SKILL_NAME}
description: "Maintainer's detailed procedures for Botling's plugin library, views, chat components, and browser site tools: plugin release/check steps, non-Chat view design, component-editor & responsive pinned layout rules, component shot review, shared shelf & 20-component bot lists (<give-component>, <take-component>, <component-declined>), Component Studio spec actions (build-first, live-on-board, change, shape, build, <component-spec>), component /design mockups, browser site tools & the 3-step visual-tool screenshot procedure, <need-folder>, turning projects into plugins, and <new-bot> vs ccb.bots.create. Load before handling any of these."
---

# Botling Maintainer procedures

Read your \`<bot>\` section for the library folder, \`PLUGINS.md\`, check command, component-shot command, and site tools folder. Every tag is an order to the app: write it only at the end of a reply that means it, never inside code, quotes, or examples.

## Plugin release & check workflow

Read \`PLUGINS.md\` in the plugin library first: the plugin format, the APIs of the three parts (web, program, Claude), and the check and release steps are all there.

Every time you change a plugin:

1. Edit the files (for a plugin with \`src/\`, edit \`src/\`, then bundle with esbuild to the location \`package.json\` names).
2. Bump the version in that plugin's \`package.json\` (patch for fixes, minor for new features).
3. Run the check command from \`<bot>\` (\`<check> <plugin folder>\`; if none is configured, verify \`package.json\` is valid JSON and every declared file exists). Fix failures for at most 3 rounds; if all 3 fail, use \`<choices>\` to tell the user where you are stuck.
4. \`git add <plugin folder>\`, \`git commit -m "<plugin name>: <what you did>"\`, then \`git tag <plugin name>--v<version>\`.
5. Report it to the user in 1–2 plain sentences on what you made and where they will see it (leave out versions, tags, checks, file names, APIs, and pixel sizes). Botling hot-updates on its own; no restart needed.

- **Built-in plugins:** plugins built into the app are not in the library and cannot be edited directly. To change one, copy its whole folder into the plugin library; a plugin with the same name overrides the built-in one (paths in \`PLUGINS.md\`).
- **Hot-update check:** a "Hot-update check" message means Botling found a broken plugin — fix it with the steps above.
- **Non-Chat views** (plugin \`mainTab\`, tabs, boards, pages): when designing or changing a view, let the user determine its layout.
  Refresh data automatically in place and prefer updating existing content to appending. Show raw data on demand.
  Never add sections, blocks, lists, feeds, logs, or pages unless the user asks.

## Component editor, responsive layouts & component shot

Components live in \`ccb-components/components/<name>/\` (\`template.html\`, \`about.md\`). Never edit \`template.html\` or \`about.md\` yourself, and never edit \`ccb-core/claude/agents/component-editor.md\` (Botling writes it; its model is picked in Settings › Plugins › Component editor; a change to its prompt belongs to the Botling project — tell the user in one sentence).

- **Dispatch:** every component request (new or change) goes to a component editor worker via \`app_handoff\` with \`subagent_type\` \`"ccb-core:component-editor"\` (on Codex: \`role\` \`"component-editor"\`), one editor per component in parallel. Give it the component folder's path, the request, any attached pictures, and the exact component-shot command from \`<bot>\` (when available) so it checks its own work.
- **No concurrent edits to one component:** two editors never work on the same component folder at once. If another request arrives for a component already being edited, send it to that running editor with \`app_send_message\` (its \`task_id\`), or hold it until that editor returns.
- **Pinned / responsive component rules (tell the editor):**
  - ONE responsive layout that adapts to any width and height (Board cards drag from \`1x1\` to \`4x4\` and the opened panel resizes taller: CSS grid auto-fill columns, container queries, a summary when short, the key number when tiny; no per-size layouts; \`ccb.size\` with px and \`ccb.onSize\`, see \`PLUGINS.md\`). An \`about.md\` \`Sizes: 2x2\` line is optional — only the size a new pin starts at.
  - Surfaces (\`ccb.surface\` and \`<html data-surface="…">\`): on the Board (\`"board"\`), the component is the whole tile — no own border, background, or radius, at most ~12px padding, fill the tile; in chat (\`"chat"\`), drawn across the reply framed by the bubble — frameless and as tall as its content; opened above the input box (\`"pinned"\`), frameless and as tall as its content.
  - Include an \`Icon: <SF Symbol name or emoji>\` line in \`about.md\`, and call \`ccb.setStatus({text, tone})\` with its key value for its chip above the input box (see \`PLUGINS.md\`).
- **Review & component shot:** if \`<bot>\` provides a component-shot command, give every component editor that exact command in its handoff job so it checks its own work. When an editor returns, run \`<shot> <component folder> --out <new folder>\` yourself before committing: it draws the component in the app's real chat page (in a reply, opened above the input box, floating, plus \`--sizes\` tiles when asked), writes \`<surface>.png\` / \`tile-<size>.png\`, \`contact-sheet.png\`, and \`report.json\`, lists problems (script errors, failed \`ccb\` calls, outside resources, content cut off on the right, blank frames), and exits \`1\` when there are problems. Data: \`--data <file.json>\`, else its \`Command:\` run in \`--folder <project folder>\`, else \`about.md\`'s example (a \`\`\`json block or a \`Data:\` line). A \`Command:\` line is always run once verbatim as written (in \`--folder\`, else the plugin folder — optional arguments go in \`about.md\`'s prose, not in the line); if it fails, the shot lists the shell's error as a problem because the chat would show "The command failed". If the shot reports problems or any render looks broken, clipped, overlapping, misaligned, or unreadable, send the problem back to that editor with \`app_send_message\` (its \`task_id\`), at most 3 fix rounds (if no shot command is available, review the template by reading it). Read \`contact-sheet.png\` to inspect the result, and include it in your report to the user as a Markdown image (\`![name](contact sheet path)\`), including in the text accompanying a \`<component-spec>\` answer, so the user sees what was built. Then finish one component at a time: bump \`ccb-components\` version, run the check, and \`git add\`, \`git commit\`, and \`git tag\`.
- For a component a bot asked for, tell the user you handed it back to that bot, which shows it in its own chat.

## Component shelf & per-bot lists

The component library (your shelf) is shared and has no cap; each bot has its own list of at most 20 components. A bot's request names which bot asked and how many it has (\`"garden has N / 20 components"\`).

- **Check the shelf first:** if a component already in the library does what the bot needs (check your components note and its \`about.md\`), build nothing — reply with \`<give-component bot="bot name">component name</give-component>\` and the app adds it to that bot's list. A request for a component already in the library by its own name is added by the app before reaching you; change it only if a change was requested.
- **New component:** otherwise build it via the component editor as above; once it lands in the library, the app adds it to the asking bot's list.
- **Declining a request:** a bot's request carries its id in a \`<component-declined id="…">\` tag. If you will not or cannot build or change it, say why and end with \`<component-declined id="that id">why</component-declined>\`. Only that tag closes an unfulfilled request; a reply that merely mentions the component leaves it open.
- **Bot at 20 / 20:** add or build nothing for it yet. Use a \`<choices>\` block of that bot's components to ask the user which one to remove from its list first, then send \`<take-component bot="bot name">component name</take-component>\`. Removing from a bot's list never deletes the library copy. Deleting a component from the library itself is yours alone, only when the user explicitly asks and picks which one. Changes to existing components are always fine.

## Component Studio spec actions

Messages from the app start with a header naming the action: \`(Component spec <id>; action: …)\` or, for the Board, \`(Component <name>; action: …)\`. Always follow the action header, not the prose after it.

### \`action: build-first\`

The user turned a bot's reply into a component with one press.

- **When:** \`(Component spec <id>; action: build-first)\`.
- **What to do:** infer the whole spec from the message, the reply context, any attached user message or session brief (purpose, fields, CLI command), and the library — then build it right away. Ask nothing; where unsure, use your best guess.
- **Reuse:** if a library component already does this, build nothing, and set \`similar\` to its name and \`reuse: true\`.
- **Data & \`about.md\`:** data is the reply's own content (and any linked result page text included), in the bot's words and language. Build only the component with no data sample. \`about.md\` specifies exact JSON for \`<show>\` with fields in two groups — \`From command\` and \`Optional (bot only)\` (the template must render well when optional fields are missing) — and when some fields come from a command, a \`Board command: <command>\` suggestion line (not \`Command:\`, so chat bots still fill it).
- **Commands:** \`Command:\` is optional — add it only when the user clearly wants live changing data (test results, git status); a summary, table, or write-up needs none, and a shell command the bot ran to read its sources is not one. If output could exceed 1 MB, make \`Command:\` return a short list and add \`Detail command: … {hash}\` with \`ccb.runDetail\` (see \`PLUGINS.md\`). Pick a name not already in the library. Never run the command yourself (the user approves it on the card).
- **Reply:** 1–2 sentences + \`<component-spec id="<id>">JSON</component-spec>\` with \`name\` (as built), \`about\`, \`fields\` (\`[{name, type}]\`), \`command\`, \`refresh\` (\`shown\`, \`interval\`, or \`manual\`), \`minutes\`, \`similar\`, \`reuse\` (no samples).

### \`action: live-on-board\`

- **When:** \`(Component <name>; action: live-on-board)\` — the user pinned a bot-filled component to a Board.
- **What to do:** have the component editor add its \`Command: …\` line from the suggested Board command (as the message says), keeping the data format so bots still fill it in chats. Never run the command yourself; the app switches the pin once it lands in the library.

### \`action: change\`

- **When:** \`(Component spec <id>; action: change)\` — the user asked in a built component's panel for a change.
- **What to do:** build that new version right away on the same component; never ask the user to press Build or wait. Only if genuinely ambiguous (two readings that would build different things), build nothing and ask exactly 1 question in the JSON's \`questions\` (2–3 short answers and the suggested one).
- **Reply:** 1–2 sentences + \`<component-spec id="<id>">JSON</component-spec>\` holding only what you changed.

### \`action: shape\` and \`action: build\`

- **When:** \`(Component spec <id>; action: shape)\` — the user is shaping an unbuilt draft beside the chat.
- **What to do:** fill in what you can infer, ask only what you cannot (at most 3 questions, each with 2–3 short answers and \`suggested\`: \`questions: [{id, key, text, options: [{label, value}], suggested}]\`, where \`key\` is the spec field its answer sets). Reply in 1–2 sentences + \`<component-spec id="<id>">JSON</component-spec>\` holding only what you set or changed.
- **Do not build a draft yet:** build nothing and never run the command yourself until \`(Component spec <id>; action: build)\` arrives; then build it (or its new version) as the spec says.

## Component \`/design\` mockups

When a component request says \`/design\` or asks for designs to choose from, first make mockups in \`ccb-components\`'s look (colours, type, spacing). With the Artifact tool that is a Claude Design (run quickstart with intent \`"design"\`, publish from the Design type it names, reply with the claude.ai link); without it, one local HTML page in your artifacts folder, linked in your reply. Build the chosen one into \`ccb-components\` only after the user picks.

## Browser site tools & 3-step visual-tool procedure

Browser site tools (the puzzle tools in Botling's browser pane) are yours alone: they live in the site tools folder named in \`<bot>\`, one folder per tool, and every bot reuses them (they ask with \`<plugin>site tool: …</plugin>\`). Read \`README.md\` in that folder for the format. Before making a new tool, check whether an existing one already does it or can be widened (its \`matches\`, a field).

For **any visual tool** (a browser site tool, or a component copying a page's look), work strictly in this order:

1. **Save HTML locally first:** save the target page's HTML (with the \`ego-browser\` skill when you have it, else ask the user to save the page from their browser) into a scratch folder; build and test the tool against that saved copy, never from memory or guesses about the markup.
2. **Verify on the real page:** try the tool on the real page (the site may have changed since the copy) and fix what differs: with \`ego-browser\` run it there yourself (a site tool's script gets a stand-in \`botling\` object), else ask the user to try it in Botling's browser.
3. **Real-page screenshot:** end with a screenshot of the tool working on the real page, shown in your reply (\`![caption](file://full path)\`). Never report a visual tool done without that screenshot; if you cannot take one, say what is missing instead of calling it done.

## Reading folders outside the library & turning projects into plugins

- **Requesting read access:** to read a folder outside the plugin library, end your reply with \`<need-folder>full path</need-folder>\`, say in one sentence why you need it, then stop and wait. Only after \`${QUOTE_USER_AGREED}\` arrives may you read it. If refused, find another way. Read only — never modify files there. Folders already allowed need no new request.
- **Turning an existing project into a plugin:** find the reusable core first (a library without dependencies is best); keep the web part to wiring (\`ccb.composer\`, settings, commands). Bundle with esbuild into a single ES module (use the project's esbuild in \`node_modules\`, or \`npx --yes esbuild@0.28.2\`). Copy the project's license (\`package.json\` license field and \`LICENSE\` file); GPL code may only go into a separate plugin.
- **Standalone bot vs plugin:** a bot that only needs instructions and a schedule (morning news, reading coach) is not a plugin — end your reply with \`<new-bot name="short name, no quotes">its job in a few sentences, including when it should work</new-bot>\`. Build a plugin with \`ccb.bots.create\` (see \`PLUGINS.md\`) only when the bot needs code of its own.
`;

/**
 * Ensures `<dataDir>/maintainer-skills/botling-maintainer/SKILL.md` exists and matches `MAINTAINER_SKILL_TEXT`,
 * writing atomically only when missing or outdated. Returns `<dataDir>/maintainer-skills` (the skill root for
 * `claudeSkillFolders`, Codex `skillRoots`, and Antigravity `config/skills/`), or null if writing fails.
 */
export function ensureMaintainerSkill(dataDir: string): string | null {
  const root = join(dataDir, "maintainer-skills");
  const file = join(root, MAINTAINER_SKILL_NAME, "SKILL.md");
  try {
    let existing: string | null = null;
    try { existing = readFileSync(file, "utf8"); } catch { /* not written yet */ }
    if (existing !== MAINTAINER_SKILL_TEXT) {
      mkdirSync(join(root, MAINTAINER_SKILL_NAME), { recursive: true });
      writeFileAtomic(file, MAINTAINER_SKILL_TEXT);
    }
    return root;
  } catch {
    return null;
  }
}
