# Trigger bench

Measures whether a bot's system prompt makes a bot answer the way the product wants for each kind of trigger: a status answer as a
`<card>`, a decision as `<choices>`, an explanation as prose, the user's language. Step M0 of the prompt architecture
(`.bot/artifacts/prompt-architecture/design.md` §6, `.bot/artifacts/prompt-restructure/proposal.md` §6).

| file | what |
|---|---|
| `../../desktop/scripts/dump-prompt.mjs` | the exact system text of a bot through the real `CoreSend.prompts()`, plus a manifest. Read only. |
| `build-cases.mjs` | builds the case set from the chat files of the data folder (`projects.json`, `projects/<id>/chat.json`) |
| `score.mjs` | the scorer: a reply's text in, features out (cards, numeric bullets, tables, `<choices>`, language share, length, shape); `judge`, `aggregate` |
| `run.mjs` | the runner: cases through `claude -p` with no tools, a budget ledger (`mayStart`, fails closed), resumable |
| `html-stub.mjs` | a stand-in for `html_preview` and `html_render` over MCP stdio (`run.mjs --html-tools`): the variant's own tool descriptions, fixed answers, nothing drawn |
| `record-cases.json` | invented cases for a worker's finished report that names a notes file (the real turn is in `data/record-real.json`) |
| `private.mjs` | `DATA_DIR` and `assertPrivate`: refuses to write cases or results anywhere git would pick them up |
| `data/` | **not in git** (`.gitignore`: `bench/*/data/`): `cases.json`, `cases.review.txt`, runs (`run1/`: `samples.jsonl`, `ledger.json`, `report.md`) |

Tests (they stay where vitest looks): `desktop/test/unit/prompt-bench.test.ts`, `desktop/test/unit/dump-prompt.test.ts`.

## Where the files live, and why

The scorer, the case builder, the runner and this README are in the repo: they are deterministic and have unit tests, and the next
prompt change (M1 on) is measured with the same code. The case set (`cases.json`) and the run results (`samples.jsonl`, `report.md`)
hold excerpts of private chats, so they are **not** in git: they live in `bench/prompt/data/` (ignored by git; `build-cases.mjs` and `run.mjs` refuse an `--out` that git does not ignore).
`build-cases.mjs` rebuilds the set from the chat archive (same seed, same archive, same cases; `--exclude id,id` drops a weak case).

## Cases

A case is one turn: the message that began it (the user's, or a worker's note to a head), the up to 6 chat messages before it, the bot it
was sent to, and the shape the trigger asks for. The label is the **expected shape from the trigger's kind, never what the real bot
answered**. The real reply only shows the situation was real (for a status case, its numbers have to stand in the context the model gets).

| class | label | the case is |
|---|---|---|
| asked | card | the user asked about progress or status; the real reply was status-shaped |
| volunteered | card | a worker's note arrived (no user message); the real reply was status-shaped |
| decision | choices | the real reply ended with a choices block |
| explanation | prose | the user asked why or what; the real reply was prose (hard negatives first: numbers in the context) |
| language | lang | Chinese after English history (expects Chinese) and English controls (expect English) |

At most N cases of a class per bot. Token-looking strings are redacted.

Hand-written cases add two shapes for a finished worker (`message.kind: "result"`: framed as the variant's `<app_task_result>` with the sentence the app
puts after it, `before` going ahead of it; `"note"` is the interim note). `record`: nobody asked for a file, so no link to a .md, .csv or log file, nothing
called the full or formal report, and every result in `must` stands in the reply itself. `link`: the user asked for `file`, so the reply links it.
A case's `harnessNote` replaces the `--tools-note` line for that case.
`step`: the worker finished a step inside a job that is still going, so the reply is at most `maxChars` characters (choices not counted), with no such link or claim.

```
node bench/prompt/run.mjs --cases bench/prompt/record-cases.json --cases bench/prompt/data/record-real.json --tools-note --setting-sources project \
  --out bench/prompt/data/record --variant main=<main checkout> --variant fix=<this checkout> --model opus --budget 5
```

## Running

```
node bench/prompt/build-cases.mjs                 # -> bench/prompt/data/cases.json
node bench/prompt/run.mjs --out bench/prompt/data/run1 \
  --variant live=<checkout at the live app's commit> --variant main=<this checkout> [--runs 3] [--budget 50] [--dry]
```

`--model` (default `opus`; `haiku` is about a tenth of the cost) and `--effort` are recorded in `results.json` and in each sample. A call runs as stream-json:
it is killed after `--idle` seconds (default 25) without a streamed token (a stalled stream) or `--timeout` seconds (150) in all, and tried again up to
`--attempts` times (4). `--tools-note` adds one line after the bot's instructions saying the session has no tools (haiku otherwise answers most status cases with a made-up tool call); its samples are kept apart and every variant gets the same line. **The note is itself a setting that moves results:** it tells the model nothing can be read, and a prompt that says "never answer that you cannot see it" or "a card is drawn by a worker" has to win against it (the M4 v2 text did not, the legacy one did). `--control` is the other setting: **no harness note at all**, the bot's prompt alone. A reply that is a made-up tool call is asked again, up to `--attempts` (8 here), so every variant ends with about the same number of scored runs; the asks are counted per variant (`toolRetries` in `results.json`, a line under each table), and a case that still answers with a tool call after the last try keeps it as a `toolAttempt`. The numbers cover the replies that were text, so a variant that reaches for tools more often is scored on fewer, easier runs: read the `toolRetries` line with the table. Samples of the two settings are kept apart (`--tools-note` and `--control` together are refused); run both variants in one run, with the same `--runs`, for a side-by-side. `--cwd <dir>` runs claude in a folder outside the repo (by default `<out>/cwd`: claude puts its working folder and git status into the model's text, and a model asked for progress then reports on the bench's own checkout); its samples are kept apart. `--dry` prints how many calls there are and an estimate. The ledger adds up `total_cost_usd` from each call (a killed call reports none: it counts at the mean of the finished calls, `lostCostOf`) and starts no call that could
take the spend over `--budget`; a rerun with the same `--out` continues (finished calls are kept in `samples.jsonl`). Two variants
whose prompt for a bot is the same text share the samples; `name=checkout@salt` makes independent samples of the same text (an A/A
replicate: the noise floor between two runs of one prompt).

Visual replies (the A1 cases of the prompt-conflicts audit): `--html-tools` gives the model Claude's `html_preview` and `html_render` as the
variant's checkout describes them, answered by `html-stub.mjs`, and a case with `"graphic": true` starts its turn with the app's visual-replies
note (`GRAPHIC_REPLY_RULE`, as `bot/delivery.ts` adds it). The expected shapes are `visual` (an html_render card, placed with a `<render>` line or
attached by a call, and no Markdown table) and `plain` (the control with the note off: no card). `--setting-sources project` leaves the user's
`~/.claude/CLAUDE.md` out, as the app's heads do; use it for language cases. Where `desktop/node_modules` is missing (the deps volume is not
mounted), build the texts elsewhere with `--dump-texts <file>` (same `--cases`, `--variant` and `--data`) and run here with `--texts <file>`.

## What it measures, and what it does not

- Tools are off (`--tools ""`): the model cannot read files or run commands. The prompt is appended to the model's system prompt
  (`--append-system-prompt`), as the app does. History is a synthetic transcript resumed with `--fork-session`, so the model sees the
  earlier turns as its own and the original is never changed. A worker's note is framed as the app frames it (`<app_worker_note>`).
- The user's own `~/.claude/CLAUDE.md` still applies to `claude -p` (a rule there such as "reply in Traditional Chinese" favours Chinese
  and can make an English control look wrong). The language class is therefore a floor check, not an absolute.
- The card checks are about stage 1 only: the bot writes a `<card>` and its text is a wish (`cardStyled`: no code, colours or component
  names, per `CARD_TAG_RULE`; `cardFewestNumbers`). Whether the card worker then draws a card is **not** measured here (see the report's gap list).
- A reply that is a pseudo tool call (`<invoke …>`: the run has no tools) is a `toolAttempt`: outside every rate, counted in the `toolAttempts` column.
- A `falseCard` is a `<card>` on any case that does not expect one (explanation, decision and language cases alike); a decision case still passes with a card next to its `<choices>`.
- The scorer is a set of regexes, and reads tags like the app's parser (`reply.ts`): outside code, case-sensitive, a `<choices>` block with no options counts for nothing. Language share uses CJK letters among the letters outside code, links and paths; "mixed" is 8% to 25%.
- Only the Claude engine is measured. Codex has no equivalent headless no-tools mode here, and Antigravity cannot be driven headlessly.
- One model and one effort (`--model`, `--effort`), a few cases per class: differences of a few points are inside the noise. Read the A/A replicate first.
