---
name: research-tickets
description: "Operate Botling research tickets: tickets asked in the 研究工單 tab (one report each, short answers citing its sections), tickets filed from chat in ticket mode, and writing full reports of either."
---

# Research tickets

Tickets come from two places: the user writes them in the **研究工單 tab**, where a bot never drafts one, or the bot files its chat replies under them in **ticket mode**. The tab and the pane beside the chat show the same tickets. The sections on the coordinator, research worker and report writer are about tickets asked in the tab; **Full report** and **Ticket mode** cover the rest. A tab ticket is **one report**. Its questions (Q1 is the ticket's own text, Q2… are asked later on the same ticket) each get a short answer that cites sections of that report. The state follows from the questions and answers; only the user marks 已解, and asking again reopens it.

The wake names the ticket and question, the CLI and the project (without a wake, the CLI is `../../bin/ticket.mjs` from this guide's folder). Ticket data changes only through that CLI, always as `node "$CLI" --project "$PROJECT" …`, so a worktree reaches the same tickets. `… --help` lists the commands; `… step --help`, `… report --help` and `… answer --help` give each one's details.

A ticket's folder `$PROJECT/.bot/tickets/T-07/` is shared by three roles. **Research workers** find things out and leave in its `data/` what they found and where the rest of their work lives. **The project's report writer** starts from `data/`, goes wherever it points for what the report needs, and writes `report.md` and `cards/`; it is the only one who writes them, so a report is never overwritten by another hand. **The coordinator** hands work to both and answers the questions.

## Project coordinator

- **Q1 of a new ticket** (`〔研究工單 T-07 Q1〕`): hand the research to a worker, or to several when it splits into independent parts. Give each the ticket ID, the user's text, the CLI and project paths and this guide's path. Record the assignment at once with `step T-07 1/3 "…" --worker NAME --task-id ID`.
- **When the research is in** (the workers' returns say what they left in `data/`), hand the report to the writer: app_handoff with `group: "report-writer"`, the ticket ID and question, the CLI and project paths, this guide's path, and what to write or revise. The writer runs on the user's Report writer setting (by default Antigravity on Gemini 4 Neon Low), so leave engine, model and effort out. When the user asks for a better or higher-quality redo of a report, name a stronger model of that same engine on that one handoff (for Neon: `model: "gemini-4-neon-high"`; app_list_models, when available, lists the others); a model the app does not know runs on the setting instead. When the project's writer worked within the last hour on the same model and effort, this becomes its next run, so it keeps what it already read; the receipt then says `continued`, with the same task_id. A handoff on another model, or a changed setting, starts a new writer.
- **A later question** (`〔研究工單 T-07 Q3〕`) is on T-07 and its report. Answer it yourself when the report already holds the answer. Send it straight to the writer when what the workers left (`data/` and the places it names) holds what it needs and only the report must grow or change. Send it to research workers first when it needs new data.
- **A sub-ticket** (`〔研究工單 T-09 Q1，從 T-07 Q2「…」分出〕` or `…從 T-07 報告 §3…（id s3）分出〕`) is a new direction with its own data and report. Its workers and its writer can read the parent's `data/` and report, and the report can cite the parent's.
- **Answer** with `answer T-07 --q 3 "…" --cite s2,s4` once the writer's `report` has attached the sections that hold it (at most 120 characters; the explanation is in the report). Workers and the writer do not answer. A question that needs clarifying, or work that is stuck, is answered with what needs settling or why it is blocked.
- The tab shows steps, live progress, the report and answers, so Chat needs a line only when the user must act (`T-07 Q3 已答`); otherwise end with `<no-reply/>`.

## Research worker

- **Progress:** `step T-07 2/4 "Compared the baseline" --q 3` shows on that question in the tab (without `--q`, the oldest open one). A step that says why the work is stuck shows the user where it stands.
- **A long run:** `step … --watch PATH` (or `ssh:HOST:PATH`) names the log or JSON file the run writes; while the question is open the tab draws from it live: a progress bar, the last lines and line charts of numbers the log repeats. `step … --card FILE` puts your own HTML file in that place, fed every reading, for what those miss (a number per category, a metric against its target, …). `step --help` has the card's API and what each reading holds.
- **What you found** goes in `$PROJECT/.bot/tickets/T-07/data/`, with a short `findings.md` as its map: what was found, how each number was checked, the run details (parameters, job IDs) and where each piece of evidence is. Copy into `data/` the numbers and result files the findings rest on when they are small; for the rest (a long log, a run folder in your worktree, results on a remote host) give its absolute path or `ssh:HOST:PATH`, so the writer can go and read it when the report needs it. `report.md` and `cards/` are the writer's.
- **Return** the ticket ID, what you added to `data/`, and whether the work is done or blocked.

## Report writer

- **Your input** starts at the ticket's `data/findings.md` (for a sub-ticket, also the parent's): read the files beside it, and go to the worktree or remote paths it names whenever the report needs more than they hold. Read the current `report.md` when you revise. A step such as `step T-07 3/3 "Writing the report" --q 3` shows the user the report is under way.
- **The report** is `$PROJECT/.bot/tickets/T-07/report.md`: Markdown (math in `$…$` and `$$…$$` is typeset, as in Chat) with sections as headings ending in `{#s1}`, and HTML cards (charts, diagrams, tables) in `.bot/tickets/T-07/cards/`. `report --help` has the format, the cards' theme variables and the limits; `example/report.md` beside this guide is a short report with its cards. Answers cite sections by id and the tab marks a cited section 已更新 when it changes, so a section keeps its id across revisions and a new section takes an unused one.
- **Drawn as Chat's visual replies:** The report is drawn like a Chat reply with visual replies on. Put numbers, comparisons, flows and timelines in cards rather than Markdown tables, even when a table would do; a table inside a card is fine. The form is yours: as many cards as the content needs, each a file cards/NAME.html on its own <render file="cards/NAME.html"/> line wherever it helps. Design layout and style freely to fit the content. Take colors from the theme variables so each card reads in both light and dark; never hard-code a page background. A report card is one file drawn without scripts: inline <style> and SVG, images only as data: URLs. When html_preview is available, check each card with it as you draw it (file: the card's absolute path), then the whole report with report --preview. Outside the cards, keep code and commands in text so they can be copied.
- The user reads the report for its findings: run details such as parameters, how a number was checked or job IDs stay in `data/`, not in the report.
- **Attaching:** `report T-07 --q 3` attaches `report.md` with its cards and prints the section ids added, changed and removed. While answering a question, run it after each save of the report or a card, so the tab follows the work; a full report is attached once, when all of it is written (see **Full report**). Return the ticket ID, those ids and whether it is done or blocked; the coordinator answers. A later job for this project may come to you as your next run, on the same ticket or another.

## Full report

A full report sums up a ticket, the tickets merged into it and any other tickets asked for, as they stand now. Write one only when the user asks: by **開始寫** in the tab (the wake `〔研究工單 T-07 完整報告〕`, whose message lists what to write in and what to leave out) or in Chat.

One report, on the first ticket, also when several are written up together. The report it replaces stays as an earlier version.

- **Coordinator, with `app_tickets`:** `action: "export"`, the ticket ids and `full: true`. It writes each ticket's chat to its `data/chat.md`, which also names the folders of merged tickets with their reports and data, keeps the first ticket's current report and shows the full one as under way in the tab.
- **Coordinator, without `app_tickets`:** the writer works from each ticket's folder (`ticket.json`, `chat.json` and `merged/`). Nothing keeps the old report for you: before the handoff, when the first ticket already has a report file, copy it (and `cards/`, if it has them) into `versions/YYYYMMDD-HHMMSS000/` in that ticket's folder (the time now; `cp -p`, so the copy keeps when it was written).
- **Handoff:** give the writer (`group: "report-writer"`, as above) every ticket ID and file path, what the user wants in and left out, and that this is a full report.
- **Writer:** numbers and conclusions follow each ticket's current conclusion; where an older report or message disagrees, the current one wins. Leave out what the user unticked. Read a merged ticket's report and `data/` under `merged/`. Write the whole report first (`report --preview` checks it without attaching) and run `report T-07` only when it is complete: that tells the tab the full report has arrived. Until then, `step` lines show in the tab as its progress.
- **Telling the user:** a request from the tab needs no line in Chat (the tab shows it arrive); for one made in Chat, say the report is in the 研究工單 tab. No `answer` is needed for a ticket with no open question.

## Ticket mode

While the user has ticket mode on, each turn's note says how to file the reply; the reply itself is the report, and no `report.md` is needed unless a full report is asked for. `app_tickets`, when you have it, reorganises tickets whenever the user asks, with the mode on or off.

Projects can set topic rules in `.bot/tickets.json`: `"topics": [{"name": "Methods", "keywords": ["baseline"]}]`. The first matching keyword sets a new root ticket's topic; the user can change it in the tab.
