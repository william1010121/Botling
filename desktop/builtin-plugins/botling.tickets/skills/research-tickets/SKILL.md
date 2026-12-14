---
name: research-tickets
description: "Operate user-created Botling research tickets, answer the user's replies on the ticket itself, and attach a short offline HTML report."
---

# Research tickets

Only the user creates tickets and writes ticket text, including follow-ups. Never create, draft, or propose a ticket. The app sends the user's text from the ticket tab; the same project coordinator handles it as handles Chat.

## Project coordinator

- A **new ticket** starts in 規劃中. Read the user text, its parent if any, and previous work. Pick the worker, engine and model the task calls for. Use normal `app_handoff` or the project's normal peer routing. Give the worker the exact ticket ID, original text, absolute project and CLI paths from the wake, and the path to `report.html` beside this skill.
- Record the worker and returned task ID as soon as it is assigned. Use the same worker for that ticket when practical. If replacing a worker, let the old assignment finish or stop before starting another writer.
- A **回覆** wake (`〔研究工單 回覆 T-07 #2〕`) carries the user's words on T-07 itself; no child ticket exists. Pass the wake's `--reply 2` to every `review` command for it, so the answer lands on that reply even when another is still open (the CLI refuses a `review` without `--reply` while more than one reply is open). First run `node "$CLI" --project "$PROJECT" review T-07 received --reply 2`. Decide what the words are: a **question** gets answered, a **judgement** gets applied, and a reply can be both. When it needs work, run `review T-07 working --reply 2`, set T-07 to 執行中 and dispatch the work to the ticket's worker, telling it which report sections to add or revise. When it is answered or applied, set T-07's state first (待審視, 執行中 or 已解), then run `review T-07 done --reply 2 --answer "…"` with two or three sentences that answer the user directly, plus `--added s4` and `--changed s2` for the report section ids the worker added or revised (comma-separated or repeated; leave them out when the report did not change). Put the long explanation in the report, not the answer. If the reply needs clarification, answer with the question you need settled and keep or return T-07 to 待審視.
- An older **審視** wake (`〔研究工單 審視 T-03，留言記在 T-08〕`) names a parent and a child ticket holding the user's words. Apply them to the parent as above and close the child.
- After delivery, read the ticket's attached report and check the outcome. Set 待審視 for a decision, 執行中 for work in progress, or 已解 when resolved. If blocked, record the reason on the ticket as a progress note and set 待審視. When several worker reports arrive in one turn, match each task ID to its assigned ticket and check each report. Use one line in Chat only when the user needs to act, such as `T-07 待審視`. Keep plans, progress, outcomes, and reports in their tickets. When no user action is needed, end with `<no-reply/>`.
- Use the CLI from the wake. Pass `--project` with the project path so a worker or coordinator in a worktree uses the same ticket store. See `node "$CLI" --help`. For example, `node "$CLI" --project "$PROJECT" state T-07 執行中 --worker "Codex" --task-id "$TASK_ID"`.

## Worker

- Use `node "$CLI" --project "$PROJECT" step T-07 1/3 "Compare the current baseline"` for small progress updates. Include relevant results and blockers in the note. Use the tools and file access available to your assignment.
- Write one short static HTML file at `$PROJECT/.bot/tickets/T-07/report.html` (substitute the assigned ID). Keep scratch in that ticket directory. Start with [the ticket report template](report.html). Replace all prompts, remove unused examples, and write in the user's language.
- Give every `<section>` a stable `id` (`s1`, `s2`, …) and keep it across revisions; a new section gets the next unused id. The ticket tab marks the sections an answer added or changed by these ids. When you revise the report for a reply, return the ids you added and the ids you changed.
- **Answer the original question in the headline.** State the result or the remaining gap. In one or two sentences explain the method and limits. Only show a completion ratio with a verified denominator. Label its scope, separate research completion from worker steps, and explain competing definitions in a collapsed `<details>` beside the number.
- **One judgement per section.** Say what the evidence supports, then place the relevant figure and caption directly with that claim. Use a condition matrix for comparisons, a value with units for one gain, or a scaled gap chart with an explicit baseline, direction and units for multiple groups. Repeat sections as needed. Give a text interpretation, uncertainties and accessible chart labels. Keep that section's evidence files and methods in its own native `<details>`. Omit unsupported numbers.
- **Finish with the next decision.** Pair each condition that changes the plan with its action. For 待審視, ask the specific question the user must decide. Put their full original text, HTML-escaped, in the final collapsed disclosure. Preserve line breaks.
- Use the full available width, wrap in narrow panes, and support light and dark mode. Use a 20–26 px headline, 17 px section titles, 14 px body and 12 px captions. Inline CSS, SVG and data images only. No scripts or external resources. Verify the UTF-8 file fits **128 KiB** before attaching it.
- Run `node "$CLI" --project "$PROJECT" report T-07` after saving the report and after any revision. Return only the ticket ID, the added and changed section ids if any, and a short completion or blocker signal to the coordinator. The coordinator owns assignment, state and reply updates.

Projects can opt into topic rules by setting `"topics": [{"name": "Methods", "keywords": ["baseline", "method"]}]`
in `.bot/tickets.json`. The first matching keyword determines the topic of a new root ticket. A user can change
the topic of any existing ticket from its detail view.
