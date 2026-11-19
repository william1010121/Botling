# Trigger bench

Measures whether a bot's system prompt makes a bot answer the way the product wants for each kind of trigger: a status answer as a
`<card>`, a decision as `<choices>`, an explanation as prose, the user's language. Step M0 of the prompt architecture
(`.bot/artifacts/prompt-architecture/design.md` §6, `.bot/artifacts/prompt-restructure/proposal.md` §6).

| file | what |
|---|---|
| `../dump-prompt.mjs` | the exact system text of a bot through the real `CoreSend.prompts()`, plus a manifest. Read only. |
| `build-cases.mjs` | builds the case set from the chat files of the data folder (`projects.json`, `projects/<id>/chat.json`) |
| `score.mjs` | the scorer: a reply's text in, features out (cards, numeric bullets, tables, `<choices>`, language share, length, shape); `judge`, `aggregate` |
| `run.mjs` | the runner: cases through `claude -p` with no tools, a budget ledger, resumable |

Tests: `desktop/test/unit/prompt-bench.test.ts`, `desktop/test/unit/dump-prompt.test.ts`.

## Where the files live, and why

The scorer, the case builder, the runner and this README are in the repo: they are deterministic and have unit tests, and the next
prompt change (M1 on) is measured with the same code. The case set (`cases.json`) and the run results (`samples.jsonl`, `report.md`)
hold excerpts of private chats, so they are **not** in git: they live in `.bot/card-scripts/prompt-bench/` (ignored by git).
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

## Running

```
node desktop/scripts/prompt-bench/build-cases.mjs --out <dir>/cases.json
node desktop/scripts/prompt-bench/run.mjs --cases <dir>/cases.json --out <dir>/run1 \
  --variant live=<checkout at the live app's commit> --variant main=<this checkout> [--runs 3] [--budget 50] [--dry]
```

`--dry` prints how many calls there are and an estimate. The ledger adds up `total_cost_usd` from each call and starts no call that could
take the spend over `--budget`; a rerun with the same `--out` continues (finished calls are kept in `samples.jsonl`). Two variants
whose prompt for a bot is the same text share the samples; `name=checkout@salt` makes independent samples of the same text (an A/A
replicate: the noise floor between two runs of one prompt).

## What it measures, and what it does not

- Tools are off (`--tools ""`): the model cannot read files or run commands. The prompt is appended to the model's system prompt
  (`--append-system-prompt`), as the app does. History is a synthetic transcript resumed with `--fork-session`, so the model sees the
  earlier turns as its own and the original is never changed. A worker's note is framed as the app frames it (`<app_worker_note>`).
- The user's own `~/.claude/CLAUDE.md` still applies to `claude -p` (a rule there such as "reply in Traditional Chinese" favours Chinese
  and can make an English control look wrong). The language class is therefore a floor check, not an absolute.
- The card checks are about stage 1 only: the bot writes a `<card>` and its text is a wish (`cardStyled`: no code, colours or component
  names, per `CARD_TAG_RULE`; `cardFewestNumbers`). Whether the card worker then draws a card is **not** measured here (see the report's gap list).
- The scorer is a set of regexes. Language share uses CJK letters among the letters outside code, links and paths; "mixed" is 8% to 25%.
- Only the Claude engine is measured. Codex has no equivalent headless no-tools mode here, and Antigravity cannot be driven headlessly.
- One model and one effort (`--model`, `--effort`), a few cases per class: differences of a few points are inside the noise. Read the A/A replicate first.
