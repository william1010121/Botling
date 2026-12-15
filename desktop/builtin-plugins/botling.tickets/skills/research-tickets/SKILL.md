---
name: research-tickets
description: "Operate user-created Botling research tickets, answer the user's replies on the ticket itself, and attach a free-form offline HTML report."
---

# Research tickets

Only the user creates tickets and writes ticket text, including follow-ups. Never create, draft, or propose a ticket. The app sends the user's text from the ticket tab; the same project coordinator handles it as handles Chat.

## Project coordinator

- A **new ticket** starts in 規劃中. Read the user text, its parent if any, and previous work. Pick the worker the task calls for; omit engine, model and effort to use the user's worker defaults unless the user asked for them in this chat or in instructions the user saved. Use normal `app_handoff` or the project's normal peer routing. Give the worker the exact ticket ID, original text, and absolute project and CLI paths from the wake.
- Record the worker and returned task ID as soon as it is assigned. Use the same worker for that ticket when practical. If replacing a worker, let the old assignment finish or stop before starting another writer.
- A **回覆** wake (`〔研究工單 回覆 T-07 #2〕`) carries the user's words on T-07 itself; no child ticket exists. Pass the wake's `--reply 2` to every `review` command for it, so the answer lands on that reply even when another is still open (the CLI refuses a `review` without `--reply` while more than one reply is open). First run `node "$CLI" --project "$PROJECT" review T-07 received --reply 2`. Decide what the words are: a **question** gets answered, a **judgement** gets applied, and a reply can be both. When it needs work, run `review T-07 working --reply 2`, set T-07 to 執行中 and dispatch the work to the ticket's worker, telling it which report sections to add or revise. When it is answered or applied, set T-07's state first (待審視, 執行中 or 已解), then run `review T-07 done --reply 2 --answer "…"` with two or three sentences that answer the user directly, plus `--added s4` and `--changed s2` for the report section ids the worker added or revised (comma-separated or repeated; leave them out when the report did not change). Put the long explanation in the report, not the answer. If the reply needs clarification, answer with the question you need settled and keep or return T-07 to 待審視.
- An older **審視** wake (`〔研究工單 審視 T-03，留言記在 T-08〕`) names a parent and a child ticket holding the user's words. Apply them to the parent as above and close the child.
- After delivery, read the ticket's attached report and check the outcome. Set 待審視 for a decision, 執行中 for work in progress, or 已解 when resolved. If blocked, record the reason on the ticket as a progress note and set 待審視. When several worker reports arrive in one turn, match each task ID to its assigned ticket and check each report. Use one line in Chat only when the user needs to act, such as `T-07 待審視`. Keep plans, progress, outcomes, and reports in their tickets. When no user action is needed, end with `<no-reply/>`.
- Use the CLI from the wake. Pass `--project` with the project path so a worker or coordinator in a worktree uses the same ticket store. Each ticket's data is in `.bot/tickets/T-07/ticket.json`; change it only through the CLI, never by editing the file. See `node "$CLI" --help`. For example, `node "$CLI" --project "$PROJECT" state T-07 執行中 --worker "Codex" --task-id "$TASK_ID"`.

## Worker

- Use `node "$CLI" --project "$PROJECT" step T-07 1/3 "Compare the current baseline"` for small progress updates. Include relevant results and blockers in the note. Use the tools and file access available to your assignment.
- Write the report as one self-contained HTML page at `$PROJECT/.bot/tickets/T-07/report.html` (substitute the assigned ID). Keep scratch in that ticket directory. Design it freely in your own style: make it good-looking, concise, and in the user's language, and answer the ticket's question first. Use whatever layout, charts or tables the content calls for; nothing beyond that is required.
- The ticket tab shows it in a scriptless sandbox, so it must work offline on its own: inline `<style>` and inline SVG; images only as `data:` URLs; no `<script>`, no external links, stylesheets, fonts or images (they are stripped). Keep it readable in the app's light and dark themes. The UTF-8 file must fit **128 KiB**.
- Put each part of the report in an element with a stable `id` (`s1`, `s2`, …; a letter first, then letters, digits, `_` or `-`) whose first direct child is its heading (`h1`–`h4` or `summary`). Keep the ids across revisions and give a new part the next unused id: the ticket tab marks the parts an answer added or changed by these ids and titles its chips with that heading. When you revise the report for a reply, return the ids you added and the ids you changed.
- Run `node "$CLI" --project "$PROJECT" report T-07` after saving the report and after any revision. Return only the ticket ID, the added and changed section ids if any, and a short completion or blocker signal to the coordinator. The coordinator owns assignment, state and reply updates.

Projects can opt into topic rules by setting `"topics": [{"name": "Methods", "keywords": ["baseline", "method"]}]`
in `.bot/tickets.json`. The first matching keyword determines the topic of a new root ticket. A user can change
the topic of any existing ticket from its detail view.
