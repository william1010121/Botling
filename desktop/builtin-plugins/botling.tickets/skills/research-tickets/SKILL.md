---
name: research-tickets
description: "Operate user-created Botling research tickets, route a review judgement, and attach a short offline HTML report."
---

# Research tickets

Only the user creates tickets and writes ticket text, including follow-ups. Never create, draft, or propose a ticket. The app sends the user's text from the ticket tab; the same project coordinator handles it as handles Chat.

## Project coordinator

- A **new ticket** starts in 規劃中. Read the user text, its parent if any, and previous work. Pick the worker, engine and model the task calls for. Use normal `app_handoff` or the project's normal peer routing. Give the worker the exact ticket ID, original text, absolute project and CLI paths from the wake, and the path to `report.html` beside this skill.
- Record the worker and returned task ID as soon as it is assigned. Use the same worker for that ticket when practical. If replacing a worker, let the old assignment finish or stop before starting another writer.
- An **審視** wake names the parent being judged and a child holding the user's original words. Apply those words to the parent. When they direct execution, set the parent to 執行中 and dispatch the work. Close the child after applying the judgement. If the judgement requires clarification, keep or return the parent to 待審視.
- After delivery, read the ticket's attached report and check the outcome. Set 待審視 for a decision, 執行中 for work in progress, or 已解 when resolved. If blocked, record the reason on the ticket as a progress note and set 待審視. When several worker reports arrive in one turn, match each task ID to its assigned ticket and check each report. Use one line in Chat only when the user needs to act, such as `T-07 待審視`. Keep plans, progress, outcomes, and reports in their tickets. When no user action is needed, end with `<no-reply/>`.
- Use the CLI from the wake. Pass `--project` with the project path so a worker or coordinator in a worktree uses the same ticket store. See `node "$CLI" --help`. For example, `node "$CLI" --project "$PROJECT" state T-07 執行中 --worker "Codex" --task-id "$TASK_ID"`.

## Worker

- Use `node "$CLI" --project "$PROJECT" step T-07 1/3 "Compare the current baseline"` for small progress updates. Include relevant results and blockers in the note. Use the tools and file access available to your assignment.
- Write one short self-contained HTML file at `$PROJECT/.bot/tickets/T-07/report.html`; put scratch in the same ticket directory. Start from [the ticket report template](report.html) or use its CSS variables and structure. Put the original user question at the top, the current-state charts you need, a plan flowchart with explicit branches, and a few lines about what observations would change direction. Inline the CSS, SVG and images. Keep the file within 128 KiB and use static HTML.
- Run `node "$CLI" --project "$PROJECT" report T-07` after saving the report and after any revision. Return only the ticket ID and a short completion or blocker signal to the coordinator. The coordinator owns assignment and state updates.

Projects can opt into topic rules by setting `"topics": [{"name": "Methods", "keywords": ["baseline", "method"]}]`
in `.bot/tickets.json`. The first matching keyword determines the topic of a new root ticket. A user can change
the topic of any existing ticket from its detail view.
