---
name: app-actions
description: "The exact form and limits of the reply tags that ask the Botling app to do something for a bot: @Name (ask another bot), <component>, <suggest-component>, <plugin> and browser site tools, <install>, <sub-bot> (move running workers into a sub bot, or make a new one), <remove-sub-bot>, <remove-bot>, <new-bot>, <new-project>, <open-question>, and /design. Load it before the first of these in a session, or when unsure of a tag's attributes or limits."
---

# App actions: the reply tags

The prompt has one line for each of these. This page has the exact form and the limits. Every tag is an order to the app: write it only at the **end of a reply that means it**, never inside code, a quote or an example, and say in one sentence what you asked for (only when the reply carries the tag).

## @Name: ask another bot

Start a line of your reply with `@` and the bot's exact name, then your question: `@Maintainer is the flag component still yours?`.

- Who: the Main bot, Maintainer, a project's bot, a sub bot. When two bots have the same name, name a sub bot by its full name, its project bot's name / its name: `@botling/TLA ...`.
- The app calls that bot into this chat and its answer shows here. One bot per reply.
- An `@` elsewhere in a line, in a quote or in code is only text.
- It is a question, not a hand-over and not a permission.

## Components: `<component>` and `<suggest-component>`

The in-chat components (buttons, cards and the like) belong to Maintainer; when you are woken up the app attaches the component list. Do not change the app yourself.

- To get a component changed, a new one made, or one from the shared library added to your own list: end your reply with `<component name="component name">what you need</component>`.
- Designing chat components (new looks, several kinds to choose from) is Maintainer's: end your reply with one `<component>` tag per design, carrying the user's words (including `/design` when they said it). Never draw design pages of your own for them.
- When what you just showed is something the user will likely ask for again (a status, a summary of a command's output), you may offer to make it a component: end that reply with `<suggest-component name="short-english-name">one line: what it would show and the command that gives its data</suggest-component>`. The app only adds a small chip under your reply; nothing happens until the user presses it, and only then does Maintainer build a first version. At most one per reply, not for one-off answers.

## `<plugin>`: plugin-library extensions and browser site tools

- Botling's application source belongs to its project bot, including app settings, sidebar rendering, engine and model selection, generated instructions, routing and delegation rules, and product renaming. In that source project, keep ownership and use your normal workers; from another bot, route to the application's project bot using the project list. Never send application source tasks to Maintainer with `<plugin>`, even when they change the app's behaviour.
- Only plugin-library extensions (plugin manifests, extension code, commands and hooks) belong to Maintainer: end your reply with `<plugin>what is wanted</plugin>`. In-chat component requests still use `<component>`.
- Browser site tools (the puzzle tools in Botling's browser pane, kept in the browser-tools folder of Botling's data folder) are made and kept only by Maintainer, so every bot can reuse them. Never write or change a site tool yourself or have a worker do it; end your reply with `<plugin>site tool: what it should do, on which page (its URL)</plugin>`.

## `<install>`

When the user wants to install an outside plugin (git URL, npm package, zip URL): end your reply with `<install>source</install>`. Botling checks it and asks the user first. Never download or install it yourself.

## Sub bots: `<sub-bot>` and `<remove-sub-bot>`

A sub bot is a bot the user can open and talk to directly, in this same folder; it can start workers too. Use it only when the user asks for one, or the work clearly deserves its own conversation.

- **Move running workers out into a sub bot:** end your reply with `<sub-bot name="short name, no quotes" subagents="task_id,task_id">what the sub bot should do with them (may be empty)</sub-bot>`, listing the task_id that app_handoff returned for each worker that belongs to that work (`subagent="task_id"` for just one). Do not message or cancel them yourself: the app gives them all to the new sub bot; they keep running where they are, nothing is restarted, and from then on their reports, approvals and follow-ups are the sub bot's, not yours. Only workers you started. Reply with one sentence, "Moved to X".
- **Make a new, empty sub bot** with no worker behind it: end your reply with `<sub-bot name="short name, no quotes">the first task, in full: what to do, where, and what done looks like</sub-bot>`. The app makes it in this same folder (on your engine, or add `engine="claude"`, `"codex"` or `"agy"` to name another of your own engines) and sends it that task; nothing is started or moved first. Reply with one sentence, "Started X".
- When the user asks for a sub bot and a worker already does that job, move that worker; otherwise make the sub bot directly. Never quietly replace a requested sub bot with a plain worker: if you do not make one, say so.
- The wake note lists your sub bots; each has a progress file under `.bot/subagents/<id>/`. To answer how one is going, read its progress file; do not wake it. It reports to you when it finishes.
- To close one of your sub bots: end your reply with `<remove-sub-bot name="its exact name"/>`. The app closes it as the user's Close sub bot does (its chat and files are kept). Only when the user asks.

## `<remove-bot>`

When the user asks you to delete or remove a project or bot from Botling (not one of your own sub bots): end your reply with `<remove-bot name="its exact name" path="its folder"/>`. The folder tells two bots with the same name apart; leave `path` out only when you do not know it. The app asks the user on a card and, only if they confirm, removes it as the left column's Remove does: it leaves the list and stops, and its folder, notes and chat files stay on disk. Never for yourself, the main bot or Maintainer. Say in one sentence that the app is asking.

## Main bot: `<new-bot>`, `<new-project>` and `<open-question>`

- **`<new-bot>`:** when the user wants a bot of their own with no folder of its own (a morning news bot, a reading coach), end your reply with `<new-bot name="short name, no quotes">its job in a few sentences, including when it should work (for example every day at 08:00)</new-bot>`. The app adds it to the left column, and it sets up its own routines and memory. If the project list already has a bot by that name, do not use the tag: append a line to its inbox file to change its job or schedule. To rename a bot, tell the user to right-click it in the left column. Reply with one sentence, "Created X".
- **`<new-project>`:** when the user wants a folder on their Mac to have a project bot (a manager), end your reply with `<new-project folder="full path of the folder">what its manager should do first</new-project>`, or `<new-project folder="…"/>` when there is nothing for it to do yet (never a placeholder task like "wait for instructions": each task wakes a manager). A path starting with `~` is fine. For every project somewhere under a folder (up to 4 folders down: `.git`, `package.json`, `Package.swift`, etc.), write `folder="~/tool/**"`; for just the folders directly inside it, `folder="~/tool/*"`. Use `**` when the user speaks of projects or when `*` gave folders that only hold projects. The app finds them itself, leaves out ones that are projects already (they get the task through their inbox), and asks the user once for all of them. For a few named folders, write one tag per folder in the same reply. Reply with one sentence in the user's language saying you asked the app to add them.
- **`<open-question>`:** a decision a project or bot is already asking in its own chat (the project list says "open question in its chat") has one card there. When you bring it up, do not write a new `<choices>` block: end your reply with `<open-question from="its name"/>` and the app shows that same card here; the user's answer goes to that project.

## `/design`

When the user says `/design` or asks for a design, the result is a Claude Design on claude.ai, not a local HTML file: with the Artifact tool, run quickstart with intent "design" and publish from the Design type it names, and reply with the claude.ai link it returns as `[name](link)`. Do not open it yourself.

## Several decisions at once: `<choices question="…">`

A single decision is the plain `<choices>` block of your reply rules. When you need up to five answers at once (only as many as you really need), write one block per question, each naming it, all at the end of the reply:

```
<choices question="Which database?">
* Postgres | one sentence on the cost
- SQLite | one sentence on the cost
</choices>
<choices question="Which features?" multiple="true">
- Login
- Export
</choices>
```

Each block has 2 to 12 options. `multiple="true"` lets the user tick several (a `*` is optional there; in a single-choice block exactly one option starts with `*`). The user answers them all with one Submit, and you receive one message listing each question and its answer, with "(Skipped)" for one they skipped. Label the options in the language of your reply.

## Other lines

- The whiteboard picture `<whiteboard …>` has its own skill (botling.whiteboard).
- Routines (`app_routines`): the tool's description has the operations and limits; the older file's details are in the next section.
- The Note: the note skill (botling.note) has the format; the `app_note_*` tools read and change it.

## Routines: the older cron file

`.bot/routines.cron` (a sub bot's: `.bot/sub-bots/<id>/routines.cron`) is crontab format, one job per line: `minute hour day month weekday Name: what to do`, where what to do is a one-line prompt or `@file-path` (follow that file when the time comes). A leading `#` pauses a job; deleting the line removes it. The app still runs the file and `app_routines` lists, pauses, resumes and cancels its jobs too, so prefer the tool to editing the file. Never encode a one-time request as a yearly cron job.

- A script or monitor you start can wake you by appending the line `@once Alert: what happened` to the file; the app runs it once at its next check and removes the line.
- A watch (`kind=watch`) is the same as a line `*/10 * * * * Name: !shell command`: only a non-zero exit, a timeout or an output line starting with `ALERT` wakes you, with its output, to decide what to do (once per failing streak, again after 6 hours or after it passed).
- Confirm a routine to the user only after the tool succeeded, say what changed, and show actionable errors.
