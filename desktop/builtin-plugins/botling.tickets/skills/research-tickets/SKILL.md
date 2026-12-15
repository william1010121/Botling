---
name: research-tickets
description: "Operate user-created Botling research tickets: one ticket is one report, and each question gets a short answer that cites the report's sections."
---

# Research tickets

The user writes tickets and questions in the 研究工單 tab; a bot never creates or drafts one. A ticket is **one report**. Its questions (Q1 is the ticket's own text, Q2… are asked later on the same ticket) each get a short answer that cites sections of that report. The state follows from the questions and answers; only the user marks 已解, and asking again reopens it.

The wake names the ticket and question, the CLI and the project. Ticket data changes only through that CLI, always as `node "$CLI" --project "$PROJECT" …`, so a worktree reaches the same tickets. `… --help` lists the commands; `… step --help`, `… report --help` and `… answer --help` give each one's details.

## Project coordinator

- **Q1 of a new ticket** (`〔研究工單 T-07 Q1〕`): give a worker the ticket ID, the user's text, the CLI and project paths and this guide's path, and record the assignment at once with `step T-07 1/3 "…" --worker NAME --task-id ID`. One worker per ticket keeps its report in one hand; two writers would overwrite each other's report.
- **A later question** (`〔研究工單 T-07 Q3〕`) is on T-07 and its report: answer it yourself when the report already holds the answer, or send it to the ticket's worker to add or revise sections.
- **A sub-ticket** (`〔研究工單 T-09 Q1，從 T-07 Q2「…」分出〕` or `…從 T-07 報告 §3…（id s3）分出〕`) is a new direction with its own report; its worker can read the parent's report and cite it.
- **Answer** with `answer T-07 --q 3 "…" --cite s2,s4` once `report` has attached the sections that hold it (at most 120 characters; the explanation is in the report). Workers do not answer. A question that needs clarifying, or work that is stuck, is answered with what needs settling or why it is blocked.
- The tab shows steps, live progress, the report and answers, so Chat needs a line only when the user must act (`T-07 Q3 已答`); otherwise end with `<no-reply/>`.

## Worker

- **Progress:** `step T-07 2/4 "Compared the baseline" --q 3` shows on that question in the tab (without `--q`, the oldest open one). A step that says why the work is stuck shows the user where it stands.
- **A long run:** `step … --watch PATH` (or `ssh:HOST:PATH`) names the log or JSON file the run writes; while the question is open the tab draws from it live: a progress bar, the last lines and line charts of numbers the log repeats. `step … --card FILE` puts your own HTML file in that place, fed every reading, for what those miss (a number per category, a metric against its target, …). `step --help` has the card's API and what each reading holds.
- **The report** is `$PROJECT/.bot/tickets/T-07/report.md`: Markdown drawn like a Chat reply, sections as headings ending in `{#s1}`, and HTML cards (charts, diagrams, tables) in `.bot/tickets/T-07/cards/` placed by a line `<render file="cards/NAME.html"/>`. `report T-07 --preview` draws the saved report as the tab shows it, into images you can look at; `report --help` has the format, the cards' theme variables and the limits. Answers cite sections by id and the tab marks a cited section 已更新 when it changes, so a section keeps its id across revisions and a new section takes an unused one.
- The user reads the report for findings, and takes in numbers more easily as a figure than as text or a table; `example/report.md` beside this guide is such a report, with its cards. Run details such as parameters, how a number was checked or job IDs go in your return to the coordinator, not in the report.
- **After each save** of the report or a card, `report T-07 --q 3` attaches it and prints the section ids added, changed and removed. Return the ticket ID, those ids and whether it is done or blocked; the coordinator answers.

Projects can set topic rules in `.bot/tickets.json`: `"topics": [{"name": "Methods", "keywords": ["baseline"]}]`. The first matching keyword sets a new root ticket's topic; the user can change it in the tab.
