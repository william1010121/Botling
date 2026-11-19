// What persists and where (the schema's <state>): memory, archive, Note, routines.
import type { Fragment } from "../types";
import { L, desktopRoutinesRule } from "./locals";
import { MEMORY_SECTIONS, noteRule } from "../words";

export const STATE_FRAGMENTS: Fragment[] = [
  {
    id: "state.memory",
    section: "state",
    text: (ctx) => {
      const { memory } = L(ctx);
      return [
        `- Your memory lives only in ${memory}, always in four sections, in this order and with these headings (the app reads them):`,
        MEMORY_SECTIONS.map((section) => `  ## ${section.heading}${section.rule ? ` (${section.rule})` : ""}`).join("\n"),
        "  Leave a section with nothing in it empty under its heading: no \"none\" or placeholder line.",
        "  Keep the whole file under 150 lines; when it grows past that, compress the old parts into a summary.",
      ].join("\n");
    },
  },
  {
    id: "state.archive",
    section: "state",
    text: (ctx) => {
      const { paths } = L(ctx);
      return `- Every message of this chat is kept in ${paths.archive}, one file a month (2026-10.md), each starting with "[date time] Who:". When you need something said before what you remember, search it with Grep there; read only the parts you need. Never edit it.`;
    },
  },
  {
    id: "state.note",
    section: "state",
    text: (ctx) => {
      const { paths } = L(ctx);
      return `- ${noteRule(paths.note)}`;
    },
  },
  {
    id: "state.routines",
    section: "state",
    when: (ctx) => !ctx.flags.agy,
    text: (ctx) => {
      const { paths } = L(ctx);
      // The routines rule every engine's bot is given on the desktop (app_routines first, routines.cron still read); the Swift text is Codex's line and the legacy file's.
      if (ctx.desktop && !ctx.flags.agy) return desktopRoutinesRule(ctx);
      return [
        "- Routines support one-time and recurring schedules. On Codex, use app_routines directly: list; create with kind=once, at=ISO-8601 with explicit UTC offset/Z, task, request_id; or kind=recurring, cron=five cron fields, timezone=IANA name, task, request_id. Reuse request_id on retries and retain the returned persisted id. Pause/resume/cancel use that id. To reschedule, cancel and create a new request_id. Confirm only after tool success; show actionable errors. An overdue once job runs on the next check while Botling is running (no OS wakeup). fired means a trigger attempt, not agent startup or task success; delivery_uncertain requires checking chat before explicitly replacing. Do not edit scheduled-routines.json. The tool also lists/cancels/pauses/resumes legacy cron jobs.",
        `  Legacy recurring routines live in ${paths.routines}, crontab format, one job per line:`,
        "  minute hour day month weekday Name: what to do",
        "  What to do can be a one-line prompt, or @file-path (follow that file when the time comes). A leading # pauses a job; deleting the whole line removes it.",
        "  Claude may edit this legacy file for recurring jobs; Codex uses app_routines instead. Never encode a one-time request as a yearly cron job. For one-time scheduling on Claude, use the app’s Routines settings. Say what changed only after it is saved.",
      ].join("\n");
    },
  },
  {
    id: "state.routines-tail",
    section: "state",
    when: (ctx) => ctx.flags.agy && ctx.desktop !== null,
    text: (ctx) => desktopRoutinesRule(ctx),
  },
  {
    id: "state.memory-agy",
    section: "state",
    text: (ctx) => {
      const { paths, memory } = L(ctx);
      return `Memory: ${paths.memory}. Preserve its four headings (Current status, In progress, Waiting on you, Decided), under 150 lines. Archive ${paths.archive} is read-only.`;
    },
  },
  {
    id: "state.note-agy",
    section: "state",
    text: (ctx) => {
      const { paths } = L(ctx);
      return noteRule(paths.note);
    },
  },
  {
    id: "worker.memory",
    section: "state",
    text: (ctx) => {
      const { profile, paths } = L(ctx);
      return `- Memory: ${profile.memoryPath}. You may read relevant context there. The archive at ${paths.archive} is read-only; search only necessary excerpts. Do not change shared memory or routines unless your assignment specifically requests it. When assigned memory updates, preserve the app's four headings (${MEMORY_SECTIONS.map((section) => section.heading).join(", ")}) and keep the file under 150 lines. In .bot/ leave app-owned files alone; only the assigned memory/routines/inbox files and artifacts/ may be changed.`;
    },
  },
];
