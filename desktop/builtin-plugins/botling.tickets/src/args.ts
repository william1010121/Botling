// The ticket CLI's command line (bin/ticket.mjs, src/cli.ts), apart so a test reads it without running a command.
import { join } from "node:path";
import { parseArgs } from "node:util";
import { LIVE_TAIL_BYTES, parseLiveSource } from "../../../plugin-sdk/live-source";
import { HTML_RENDER_BASE_STYLE } from "../../../plugin-sdk/research-tickets";
import { LIVE_CARD_LIMIT } from "../../../plugin-sdk/tickets/card-file";
import type { WatchChange } from "../../../plugin-sdk/tickets/store";
import { CARD_LINES, CARD_MAX_HEIGHT, CARD_THEME_VARS } from "./live-card";
import { ANSWER_LIMIT, CITE_LIMIT, SECTION_LIMIT } from "../../../plugin-sdk/tickets/model";
import { PREVIEW_PAGE, PREVIEW_PAGES, PREVIEW_WIDTH } from "./preview";
import { CARD_COUNT_LIMIT, CARD_LIMIT as REPORT_CARD_LIMIT, REPORT_MD_LIMIT, REPORT_TOTAL_LIMIT } from "../../../plugin-sdk/tickets/report-md";

const KiB = (bytes: number) => `${bytes / 1024} KiB`;
/** The example report shipped beside the skill (bin/ and src/ are both one level under the plugin folder). */
export const EXAMPLE_REPORT = join(__dirname, "..", "skills", "research-tickets", "example");
const KB = (bytes: number) => `${bytes / 1024} KB`;
/** Words on lines of at most 88 characters, each indented two spaces. */
const wrap = (words: readonly string[]) => words.reduce<string[]>((lines, word) => {
  const last = lines.at(-1);
  if (last !== undefined && last.length + 1 + word.length <= 86) lines[lines.length - 1] = last + " " + word;
  else lines.push(word);
  return lines;
}, []).map(line => "  " + line).join("\n");
/** The chat card defaults' variable names (html-render-style.ts), as a report card gets them. */
const renderVars = wrap([...new Set(HTML_RENDER_BASE_STYLE.match(/--[a-z0-9-]+(?=:)/g) ?? [])]);

export const help = `Usage: node ticket.mjs [--project DIR] <command>
  list                                  List the project's tickets with their state
  step T-01 1/3 "Inspect baseline"       Record a progress step (on the oldest open
                                        question, or --q N); the coordinator adds
                                        --worker NAME --task-id ID when it assigns one
  step T-01 2/5 "Job 3537 sent" --watch ssh:HOST:~/runs/3537/train.log
                                        Also name the log or JSON file a long run
                                        writes; the tab shows its progress live;
                                        repeat --watch for runs side by side
  step T-01 2/5 "Job 3537 sent" --card .bot/tickets/T-01/progress.html
                                        Also show your own HTML file as that live
                                        progress, fed each reading of --watch
  report T-01                           Attach .bot/tickets/T-01/report.md and its
                                        cards; prints the section ids it added,
                                        changed or removed
  report T-01 --preview                 Draw the saved report as the tab shows it,
                                        into PNG files to look at
  answer T-01 --q 2 "One sentence." --cite s3,s1
                                        Answer question 2 citing report sections
<command> --help prints the details (step --help: --watch and the card's API;
report --help: the report's format).
The state is derived: a ticket is 執行中 until every question is answered, then 待審視;
only the user marks it 已解.
`;

const stepHelp = `Usage: node ticket.mjs [--project DIR] step T-01 STEP "NOTE" [--q N] [--watch SOURCE] [--card FILE]
Records a progress step (STEP such as 2/5, NOTE one line) on question N, by default the
oldest open one; the tab shows it as that question's progress. The coordinator adds
--worker NAME --task-id ID when it assigns the ticket.

--watch SOURCE
  The file a long run writes its progress to: a log or a JSON file, as a path (absolute,
  ~/…, or relative to the project) or ssh:HOST:PATH (HOST from your ssh config; the tab
  asks the user once to allow reading on that host). While the ticket is shown and the
  question is open, the app reads the file's last ${KB(LIVE_TAIL_BYTES)} about every 5 s and draws
  the progress it finds (steps x/y, a percent, a tqdm bar, JSON fields, line charts of
  numbers the log repeats). Each --watch adds a source that stays on the panel and is
  read until cleared: repeat --watch for runs side by side, and for the next run in turn
  give --watch off --watch NEW so the finished one stops being read (--watch off alone
  clears them all).
  Each reading sees only that tail, so earlier lines of a long log are out of reach. To
  show a run's whole history, have the run also write a small JSON file with all its
  numbers so far and watch that file.

--card FILE
  An HTML file in the project (path absolute or relative to the project) the tab shows
  in place of its own drawing, posting each --watch source's reading into it. It is
  read when named: run step … --card FILE again after editing the file. --card off
  clears it.
  Shown while the question it was named for is open, with or without --watch.

The card file
  Runs in a sandboxed frame that allows scripts and nothing else, offline: inline
  <script> and <style>, data: images and fonts, no network. At most ${KiB(LIVE_CARD_LIMIT)}.
  It is as wide as the progress area; its height follows its content (at most
  ${CARD_MAX_HEIGHT} px). An uncaught error shows the app's own drawing instead.
  botling.onData(fn) calls fn(d) once per source with its latest reading now, and again
  for each source on every new reading; keep what you draw by d.source.
  botling.readings is the latest reading of each source, in d.sources order;
  botling.data is the last one posted. The frame is kept between readings, so what the
  card keeps in variables stays while the ticket stays open; opened again, it starts
  afresh from the current tails.
  d = {
    source:   the --watch text this reading is about, or null (no --watch)
    label:    its short name, unique among the ticket's sources (ocr-v2/eval.log), or null
    sources:  all the ticket's --watch sources, in order
    status:   "ok" | "waiting" (not read yet) | "approve" (the user has not allowed
              the host yet) | "error" (the last read failed) | "none" (no --watch)
    error:    the last read's error, or null
    readAt:   when the last good read was (ms since 1970), or null
    lines:    the tail's last ${CARD_LINES} lines or fewer, oldest first, escapes removed
    json:     the tail as JSON: all of it when it is one value, else its last line
              that is one; null when none is
    progress: the app's own reading { kind, current, total, percent, detail, lines },
              or null
    theme:    { mode: "light" | "dark", vars: { "--text": "…", … } }
  }
  The theme's variables are also set on <html> (with data-theme), so CSS can use them:
${wrap(CARD_THEME_VARS)}
`;

const reportHelp = `Usage: node ticket.mjs [--project DIR] report T-01 [--q N]
       node ticket.mjs [--project DIR] report T-01 --preview [--theme light]
Attaches the ticket's report and records which of its sections changed for question N,
by default the oldest open one; prints the section ids added, changed and removed. Run
it after every save of the report or a card: answers cite sections by id, and a cited
section that changes later is marked 已更新 in the tab.

--preview draws the saved report.md and its cards as the tab draws them, ${PREVIEW_WIDTH} px wide, in
the dark theme (--theme light: the light one), without attaching anything. It prints the
PNG files (.bot/tickets/T-01/preview-1.png, …; one per ${PREVIEW_PAGE} px of report, at most
${PREVIEW_PAGES}) and the cards that are missing or too large. It needs Google Chrome or another
Chromium browser on this machine (BOTLING_CHROME names one) and runs it headless: no window
opens. Without one it stops with an error; the report can still be attached. It also prints
the report's length in characters and the numbers shown more than once, with where.

The report: .bot/tickets/T-01/report.md
  Markdown, drawn in the tab as a reply in Chat (headings, lists, tables, code, bold;
  math in $…$, $$…$$, \\(…\\) or \\[…\\] typeset as Chat typesets it; links show as chips
  and open nothing), in the app's light or dark theme. Other HTML in it shows as text,
  except these lines:
  ## Title {#s1}
    A section: a heading that ends in {#id} (a letter, then letters, digits, _ or -,
    at most 64). It runs to the next heading of its level or higher. Keep an id while
    the section stays; give a new section an id not used before.
  <render file="cards/NAME.html"/>
    A card, on a line of its own (not in a list or quote): the file
    .bot/tickets/T-01/cards/NAME.html (NAME: letters, digits, _ or -) drawn there.
    A change to a card's file changes the section it is in.
  <details id="s9"><summary>Title</summary>
  …Markdown…
  </details>
    A folded block (the summary may be on its own line; the id is optional: with one
    the block is a section titled by its summary).

A card: cards/NAME.html
  An HTML document drawn in place without scripts: <script>, frames, forms and every
  outside URL are removed (inline <style> and SVG stay; images only as data: URLs).
  Its CSS applies to the card alone (:root and html mean the card, body its content).
  It is as wide as the text column and as tall as its content. It starts from the chat
  cards' defaults, whose variables follow the light or dark theme:
${renderVars}
  and the classes .bt-title and .bt-sub.

Limits: report.md ${KiB(REPORT_MD_LIMIT)}; each card ${KiB(REPORT_CARD_LIMIT)}; report.md and its cards together
${KiB(REPORT_TOTAL_LIMIT)}; ${CARD_COUNT_LIMIT} cards; ${SECTION_LIMIT} sections.
Without report.md, an older report.html is read.

An example report, from made-up data, with its cards beside it in cards/:
  ${EXAMPLE_REPORT}/report.md
`;

const answerHelp = `Usage: node ticket.mjs [--project DIR] answer T-01 --q N "One or two sentences." --cite s3,s1
Answers question N in at most ${ANSWER_LIMIT} characters, citing up to ${CITE_LIMIT} sections of the attached
report (run report first). Without --q only when exactly one question is open; --q on an
answered question corrects its answer.
`;

/** The CLI's help: the overview, or one command's details (`step --help`). */
export function helpFor(command?: string) {
  return command === "step" ? stepHelp : command === "report" ? reportHelp : command === "answer" ? answerHelp : help;
}

const removed: Record<string, string> = {
  state: "state was removed: the state follows the questions and answers (the user marks 已解).",
  review: "review was removed: answer the question with answer T-01 --q N \"…\" --cite s1.",
};

export type Command =
  | { command: "list" }
  | { command: "step"; id: string; step: string; note: string; q?: number; assigned?: { worker: string; taskId: string }; watch?: WatchChange; card?: string | null }
  | { command: "report"; id: string; q?: number; preview?: "dark" | "light" }
  | { command: "answer"; id: string; q?: number; text: string; cites: string[] };

/** Reads the command line; refuses an option that does not belong to the command. `topic`: the command `--help` came with. */
export function parseCommand(args: string[]): { project?: string; help: boolean; topic?: string; run?: Command } {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      project: { type: "string" }, help: { type: "boolean" }, q: { type: "string" },
      worker: { type: "string" }, "task-id": { type: "string" }, cite: { type: "string", multiple: true }, watch: { type: "string", multiple: true }, card: { type: "string" },
      preview: { type: "boolean" }, theme: { type: "string" },
    },
  });
  if (values.help) return { project: values.project, help: true, ...(positionals[0] ? { topic: positionals[0] } : {}) };
  const [command = "", id, ...rest] = positionals;
  if (Object.hasOwn(removed, command)) throw new Error(removed[command]);
  const { worker, cite } = values, taskId = values["task-id"];
  if ((worker !== undefined || taskId !== undefined) && (command !== "step" || !worker || !taskId)) {
    throw new Error("--worker and --task-id go together, with step.");
  }
  if (cite !== undefined && command !== "answer") throw new Error("--cite goes with answer.");
  if (values.watch !== undefined && command !== "step") throw new Error("--watch goes with step.");
  const sources = (values.watch ?? []).filter(source => source !== "off"), off = values.watch?.includes("off") === true;
  for (const source of sources) parseLiveSource(source);
  const watch = values.watch === undefined ? {} : {
    watch: off ? (sources.length ? { clear: true as const, add: sources } : null) : sources.length === 1 ? sources[0]! : sources,
  };
  if (values.card !== undefined && command !== "step") throw new Error("--card goes with step.");
  if (values.card !== undefined && !values.card.trim()) throw new Error("--card takes the path of an HTML file in the project, or off.");
  const card = values.card === undefined ? {} : { card: values.card === "off" ? null : values.card };
  if (values.preview && command !== "report") throw new Error("--preview goes with report.");
  if (values.theme !== undefined && !values.preview) throw new Error("--theme goes with report --preview.");
  if (values.theme !== undefined && values.theme !== "light" && values.theme !== "dark") throw new Error("--theme is light or dark.");
  if (values.preview && values.q !== undefined) throw new Error("--preview draws the saved report and takes no --q.");
  const preview = values.preview ? { preview: values.theme === "light" ? "light" as const : "dark" as const } : {};
  if (values.q !== undefined && !["step", "report", "answer"].includes(command)) throw new Error("--q goes with step, report or answer.");
  if (values.q !== undefined && !/^[1-9]\d{0,2}$/.test(values.q)) throw new Error("--q takes a question number such as 2.");
  const q = values.q === undefined ? {} : { q: Number(values.q) };
  const ids = (list?: string[]) => (list ?? []).flatMap(item => item.split(",")).map(item => item.trim()).filter(Boolean);
  let run: Command | undefined;
  if (command === "list" && positionals.length === 1) run = { command };
  else if (command === "step" && id && rest.length === 2 && rest[0] && rest[1]) {
    run = { command, id, step: rest[0], note: rest[1], ...q, ...(worker && taskId ? { assigned: { worker, taskId } } : {}), ...watch, ...card };
  } else if (command === "report" && id && rest.length === 0) run = { command, id, ...q, ...preview };
  else if (command === "answer" && id && rest.length === 1 && rest[0]) run = { command, id, ...q, text: rest[0], cites: ids(cite) };
  if (!run) throw new Error(help);
  return { project: values.project, help: false, run };
}
