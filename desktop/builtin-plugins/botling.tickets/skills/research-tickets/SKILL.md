---
name: research-tickets
description: "Operate user-created Botling research tickets: one ticket is one report; answer each question in one line that cites the report's sections."
---

# Research tickets

Only the user writes tickets and questions; never create or draft one. A ticket is **one report**. Its questions (Q1 is the ticket's own text, Q2… are asked later on the same ticket) each get a one-line answer that cites sections of that report. The state follows from the questions and answers; only the user marks 已解, and asking again reopens it. The CLI path, project path and question number are in the wake. Change ticket data only through the CLI, always as `node "$CLI" --project "$PROJECT" …` so a worktree uses the same tickets (`… --help` lists the commands).

## Project coordinator

- **Q1 of a new ticket** (`〔研究工單 T-07 Q1〕`): hand it to a worker with the ticket ID, the user's text and the CLI and project paths, and record the assignment at once: `node "$CLI" --project "$PROJECT" step T-07 1/3 "…" --worker NAME --task-id ID`. Keep one worker per ticket when practical, and never two writers on one report.
- **A later question** (`〔研究工單 T-07 Q3〕`): it is on T-07 itself. Answer it directly when you can; otherwise send it to the ticket's worker to add or revise sections of the same report.
- **A sub-ticket** (`〔研究工單 T-09 Q1，從 T-07 Q2「…」分出〕` or `…從 T-07 報告 §3…（id s3）分出〕`): a new direction with its own report. Its worker reads the parent's report and may cite it.
- **Answer** each question once the report holds it: `node "$CLI" --project "$PROJECT" answer T-07 --q 3 "One or two sentences." --cite s2,s4`. Only you answer; workers never run `answer`. At most 120 characters; the explanation belongs in the report. Cite the sections that hold it, after `report` has run. Pass `--q` whenever more than one question is open. If the question needs clarification, or the work is stuck, answer with what you need settled or why it is blocked.
- In Chat, write one line only when the user must act (`T-07 Q3 已答`); otherwise end with `<no-reply/>`. Keep plans and progress on the ticket.

## Worker

- Record progress with `node "$CLI" --project "$PROJECT" step T-07 2/4 "Compared the baseline" --q 3` (the question you work on; without `--q` the oldest open one). When stuck, record why in a step before you return.
- Live progress of a long run: `step T-07 3/5 "…" --watch "ssh:HOST:~/runs/3537/train.log"` names the file the run writes (a log or JSON file; a path, or `ssh:HOST:PATH`). While the ticket is shown, the app reads its last 64 KB every 5 s and draws the progress. `--card .bot/tickets/T-07/progress.html` shows your own HTML file (in the project, at most 128 KiB, offline: inline `<script>` and `<style>`, `data:` images, no network) in place of that default. The app loads it once and posts each reading into it: `botling.onData(d => …)` is called on every post, and at once if one already came, with `d = { source, status, error, readAt, lines, json, progress, theme }` — `lines`: up to the tail's last 500 lines; `json`: the file parsed as JSON, else its last line that is JSON (or null); `progress`: the app's own parse (`kind`, `current`, `total`, `percent`, `detail`); `theme`: `mode` light/dark and the app's CSS variables (also set on `<html>`). Its height follows its content; an uncaught error shows the default instead. Run `--card` again after editing the file to reload it; `--watch off` / `--card off` clear them.
- Write the report as one self-contained HTML page at `$PROJECT/.bot/tickets/T-07/report.html`. Design it freely in your own style: good-looking, concise, in the user's language, the answer first.
- It is shown in a scriptless sandbox and must work offline: inline `<style>` and SVG, images only as `data:` URLs, no `<script>`, no external links, fonts or images. Readable in light and dark themes. At most **128 KiB**.
- Put each part in an element with a stable `id` (`s1`, `s2`, …; a letter, then letters, digits, `_` or `-`) whose first direct child is its heading (`h1`–`h4` or `summary`). Keep ids across revisions, revise a part in place, and give a new part the next unused id: answers cite parts by id, and a cited part that changes later is marked 「已更新」.
- After every save run `node "$CLI" --project "$PROJECT" report T-07 --q 3`; it prints the ids added, changed and removed. Do not run `answer`: return the ticket ID, those ids and a short done or blocked signal, and the coordinator answers.

Projects can set topic rules in `.bot/tickets.json`: `"topics": [{"name": "Methods", "keywords": ["baseline"]}]`. The first matching keyword sets a new root ticket's topic; the user can change it in the tab.
